// Joins a LiveKit room and publishes the pipeline's pre-encoded H.264 as a
// screen-share track. Reports progress as one JSON object per line on stdout.

use crate::pipeline::{self, Config, Exit, Handle};
use anyhow::{anyhow, Result};
use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend, VideoEncoding};
use livekit::prelude::*;
use livekit::webrtc::stats::{IceCandidatePairState, RtcStats};
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::io::AsyncBufReadExt;

/// The server's bandwidth estimate starts low and ramps up; starting the encoder at the full
/// rate queues the first big frames in the sender's pacer and the viewer drops frames to catch up.
const START_KBPS: u32 = 5000;
const MIN_KBPS: u32 = 1500;
const MAX_KBPS: u32 = 100_000;
const STALL_AFTER: Duration = Duration::from_secs(5);
const STALL_FRAMES: u64 = 30;
/// Frame gaps the reported percentile covers: about 10 s at 60 fps.
const GAP_WINDOW: usize = 600;
const STATS_TIMEOUT: Duration = Duration::from_millis(500);

/// What a busy 1080p60 picture needs. Measured on AMD: asked for less, it keeps sending ~5 Mbps
/// whatever is asked, where 720p60 comes down to ~2.4. Other sizes scale with their pixel rate.
const MIN_KBPS_1080P60: f64 = 4500.0;
/// How far above a size's minimum the rate must be to go back up to it.
const RECOVER_MARGIN: f64 = 1.3;
/// Seconds without another change after the start (the estimate is still ramping) or a change.
const SETTLE_S: u32 = 10;
const DOWN_AFTER_S: u32 = 3;
const UP_AFTER_S: u32 = 10;
const CALM_AFTER_S: u32 = 20;

struct Rung {
    max_height: u32,
    min_kbps: u32,
}

/// Which output size to encode. It steps down when the rate is too low for a picture that is
/// using all of it, and back up once the rate has recovered or the picture has been calm for long
/// (a still screen costs little at any size, and its text is readable at full size).
struct Ladder {
    /// Best first: the size the share asked for, then the smaller ones.
    rungs: Vec<Rung>,
    at: usize,
    /// Consecutive seconds each condition has held.
    age: u32,
    starved: u32,
    roomy: u32,
    calm: u32,
}

impl Ladder {
    /// `width` x `height` is what `max_height` (0 = the source's own) comes out as.
    fn new(max_height: u32, width: u32, height: u32, fps: u32) -> Self {
        let rung = |max_height, w: u32, h: u32| {
            let share = (w as f64 * h as f64 * fps as f64) / (1920.0 * 1080.0 * 60.0);
            Rung { max_height, min_kbps: (MIN_KBPS_1080P60 * share) as u32 }
        };
        let mut rungs = vec![rung(max_height, width, height)];
        // Only steps that shrink the picture by a worthwhile amount.
        for (above, smaller) in [(1200, 1080), (900, 720)] {
            if height >= above {
                rungs.push(rung(smaller, width * smaller / height, smaller));
            }
        }
        Ladder { rungs, at: 0, age: 0, starved: 0, roomy: 0, calm: 0 }
    }

    /// Once a second, with the rate asked of the encoder and what it sent: the new maximum height
    /// when it is time to change.
    fn tick(&mut self, target_kbps: u32, sent_kbps: f64) -> Option<u32> {
        let target = target_kbps as f64;
        let smaller = self.at + 1 < self.rungs.len();
        let starved = smaller && target_kbps < self.rungs[self.at].min_kbps && sent_kbps >= target * 0.75;
        let roomy = self.at > 0 && target >= self.rungs[self.at - 1].min_kbps as f64 * RECOVER_MARGIN;
        let calm = self.at > 0 && sent_kbps <= target * 0.3;
        let count = |held: u32, now: bool| if now { held + 1 } else { 0 };
        self.starved = count(self.starved, starved);
        self.roomy = count(self.roomy, roomy);
        self.calm = count(self.calm, calm);
        self.age += 1;
        if self.age <= SETTLE_S {
            return None;
        }
        let next = if self.starved >= DOWN_AFTER_S {
            self.at + 1
        } else if self.roomy >= UP_AFTER_S || self.calm >= CALM_AFTER_S {
            self.at - 1
        } else {
            return None;
        };
        (self.at, self.age, self.starved, self.roomy, self.calm) = (next, 0, 0, 0, 0);
        Some(self.rungs[next].max_height)
    }

    fn can_change(&self) -> bool {
        self.rungs.len() > 1
    }

    /// A size wouldn't start: stay where the share is from now on.
    fn stay_at(&mut self, max_height: u32) {
        self.rungs.retain(|r| r.max_height == max_height);
        self.at = 0;
    }
}

fn emit(v: Value) {
    println!("{v}");
}

/// The encoder's rate: the server's latest estimate, never above the limit set for the share.
struct Rate {
    limit: u32,
    estimate: u32,
}

impl Rate {
    fn new(limit: u32) -> Self {
        Rate { limit: limit.clamp(MIN_KBPS, MAX_KBPS), estimate: START_KBPS }
    }

    fn set_limit(&mut self, kbps: u32) {
        self.limit = kbps.clamp(MIN_KBPS, MAX_KBPS);
    }

    fn set_estimate(&mut self, bps: u64) {
        self.estimate = ((bps / 1000) as f64 * 0.92) as u32;
    }

    fn kbps(&self) -> u32 {
        self.estimate.clamp(MIN_KBPS, self.limit)
    }
}

/// Notices an encoder that keeps being offered frames and no longer returns any. A static screen
/// offers nothing, so it never counts.
#[derive(Default)]
struct Stall {
    encoded: u64,
    offered: u64,
    since: Option<Instant>,
}

impl Stall {
    fn observe(&mut self, now: Instant, offered: u64, encoded: u64) -> bool {
        if encoded != self.encoded {
            *self = Stall { encoded, offered, since: None };
            return false;
        }
        if offered == self.offered {
            return false;
        }
        let since = *self.since.get_or_insert(now);
        now.duration_since(since) >= STALL_AFTER && offered - self.offered >= STALL_FRAMES
    }
}

/// Cumulative counters of the outgoing video, as WebRTC reports them.
#[derive(Default, Clone, Copy)]
struct Net {
    sent: u64,
    lost: i64,
    nack: u32,
    pli: u32,
    retransmitted: u64,
    send_delay_s: f64,
    rtt_s: Option<f64>,
    available_bps: Option<f64>,
}

fn read_net(stats: &[RtcStats]) -> Option<Net> {
    let video = stats.iter().find_map(|s| match s {
        RtcStats::OutboundRtp(o) if o.stream.kind == "video" => Some(o),
        _ => None,
    })?;
    let mut net = Net {
        sent: video.sent.packets_sent,
        nack: video.outbound.nack_count,
        pli: video.outbound.pli_count,
        retransmitted: video.outbound.retransmitted_packets_sent,
        send_delay_s: video.outbound.total_packet_send_delay,
        ..Default::default()
    };
    for s in stats {
        match s {
            RtcStats::RemoteInboundRtp(r) if r.stream.ssrc == video.stream.ssrc => {
                net.lost = r.received.packets_lost;
                net.rtt_s = Some(r.remote_inbound.round_trip_time);
            }
            RtcStats::CandidatePair(p)
                if p.candidate_pair.nominated && p.candidate_pair.state == Some(IceCandidatePairState::Succeeded) =>
            {
                net.available_bps = Some(p.candidate_pair.available_outgoing_bitrate);
            }
            _ => {}
        }
    }
    Some(net)
}

fn tenth(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// Adds what happened between two samples to the stats line.
fn add_net(line: &mut Value, prev: &Net, cur: &Net) {
    let sent = cur.sent.saturating_sub(prev.sent);
    let lost = (cur.lost - prev.lost).max(0) as f64;
    line["loss_pct"] = json!(if sent > 0 { tenth((lost * 100.0 / sent as f64).min(100.0)) } else { 0.0 });
    line["nack"] = json!(cur.nack.saturating_sub(prev.nack));
    line["pli"] = json!(cur.pli.saturating_sub(prev.pli));
    line["retransmitted"] = json!(cur.retransmitted.saturating_sub(prev.retransmitted));
    // Time packets waited in the sender's pacer: grows when frames are bigger than the link takes.
    if sent > 0 {
        line["send_delay_ms"] = json!(tenth((cur.send_delay_s - prev.send_delay_s).max(0.0) * 1000.0 / sent as f64));
    }
    if let Some(rtt) = cur.rtt_s {
        line["rtt_ms"] = json!((rtt * 1000.0).round());
    }
    if let Some(bps) = cur.available_bps {
        line["available_kbps"] = json!((bps / 1000.0).round());
    }
}

fn start_pipeline(cfg: Config, source: &NativeVideoSource) -> Result<Handle> {
    let source = source.clone();
    pipeline::start(
        cfg,
        Box::new(move |f| {
            let frame = EncodedVideoFrame {
                codec: EncodedVideoCodec::H264,
                payload: &f.data,
                timestamp_us: f.ts_us,
                frame_type: if f.key { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                resolution: VideoResolution { width: f.width, height: f.height },
                frame_metadata: None,
            };
            let _ = source.capture_encoded_frame(&frame);
        }),
    )
}

/// Replaces the running pipeline with one of another size, going back to the previous one if the
/// new one won't start. `None` when the captured source went away instead; the flag says whether
/// the size changed.
fn resize(old: Handle, next: Config, previous: Config, source: &NativeVideoSource) -> Result<Option<(Handle, bool)>> {
    if old.stop()? == Exit::SourceClosed {
        return Ok(None);
    }
    match start_pipeline(next, source) {
        Ok(handle) => Ok(Some((handle, true))),
        Err(e) => {
            eprintln!("resolution change failed, keeping the previous one: {e:#}");
            Ok(Some((start_pipeline(previous, source)?, false)))
        }
    }
}

pub async fn run(cfg: Config, url: String, token: String) -> Result<()> {
    let (w, h) = pipeline::probe_size(&cfg)?;
    let (room, mut events) = Room::connect(&url, &token, RoomOptions::default())
        .await
        .map_err(|e| anyhow!("connect failed: {e}"))?;
    emit(json!({ "event": "connected", "identity": room.local_participant().identity().as_str() }));

    let resolution = VideoResolution { width: w, height: h };
    let source = NativeVideoSource::new_encoded(resolution.clone());
    let track = LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(source.clone()));
    let options = TrackPublishOptions {
        video_codec: VideoCodec::H264,
        video_encoder: VideoEncoderBackend::PreEncoded,
        simulcast: false,
        source: TrackSource::Screenshare,
        // Without this the SDK picks a ~3 Mbps screenshare preset as the ceiling of
        // the server's bandwidth estimate. The real cap is applied by the helper.
        video_encoding: Some(VideoEncoding { max_bitrate: 20_000_000, max_framerate: cfg.fps as f64 }),
        ..Default::default()
    };
    room.local_participant()
        .publish_track(LocalTrack::Video(track), options)
        .await
        .map_err(|e| anyhow!("publish failed: {e}"))?;

    let mut rate = Rate::new(cfg.kbps);
    // The size being encoded; the ladder changes its maximum height.
    let mut current = Config { kbps: rate.kbps(), ..cfg.clone() };
    let mut handle = start_pipeline(current.clone(), &source)?;
    let mut ladder = Ladder::new(cfg.max_height, handle.width, handle.height, cfg.fps);
    emit(json!({ "event": "started", "width": handle.width, "height": handle.height, "encoder": handle.encoder }));

    let mut ctl = handle.ctl.clone();
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut tick = tokio::time::interval(Duration::from_millis(50));
    let mut last_stats = Instant::now();
    let mut prev = (0u64, 0u64, 0u64, 0u64);
    let mut prev_net: Option<Net> = None;
    let mut gaps: VecDeque<u32> = VecDeque::new();
    let mut stall = Stall::default();
    let mut stalled = false;
    loop {
        tokio::select! {
            _ = tick.tick() => {
                // It ended on its own (error, closed window); handle.stop() below says why.
                if handle.is_finished() {
                    break;
                }
                if source.take_keyframe_request() {
                    ctl.force_key.store(true, Ordering::Relaxed);
                }
                if let Some(t) = source.take_rate_control_request() {
                    rate.set_estimate(t.target_bitrate_bps);
                    ctl.kbps.store(rate.kbps(), Ordering::Relaxed);
                }
                let mut change_to = None;
                if last_stats.elapsed() >= Duration::from_secs(1) {
                    let dt = last_stats.elapsed().as_secs_f64();
                    last_stats = Instant::now();
                    let c = &ctl.counters;
                    let (cap, enc, bytes, lat) = (
                        c.captured.load(Ordering::Relaxed),
                        c.encoded.load(Ordering::Relaxed),
                        c.bytes.load(Ordering::Relaxed),
                        c.lat_us_sum.load(Ordering::Relaxed),
                    );
                    if stall.observe(last_stats, cap.saturating_sub(c.dropped_rate.load(Ordering::Relaxed)), enc) {
                        stalled = true;
                        break;
                    }
                    let new_gaps = std::mem::take(&mut *c.gaps_us.lock().unwrap());
                    gaps.extend(new_gaps);
                    while gaps.len() > GAP_WINDOW {
                        gaps.pop_front();
                    }
                    let mut window: Vec<u32> = gaps.iter().copied().collect();
                    let p99 = pipeline::percentile(&mut window, 99);
                    let de = enc - prev.1;
                    let sent_kbps = (bytes - prev.2) as f64 * 8.0 / 1000.0 / dt;
                    // A change restarts the pipeline, so none is considered while that couldn't work.
                    if ladder.can_change() && pipeline::can_start(&current) {
                        change_to = ladder.tick(rate.kbps(), sent_kbps);
                    }
                    let mut line = json!({
                        "event": "stats",
                        "width": handle.width,
                        "height": handle.height,
                        "captured_fps": ((cap - prev.0) as f64 / dt).round(),
                        "encoded_fps": (de as f64 / dt).round(),
                        "kbps": sent_kbps.round(),
                        "target_kbps": ctl.kbps.load(Ordering::Relaxed),
                        "encode_ms": if de > 0 { tenth((lat - prev.3) as f64 / de as f64 / 1000.0) } else { 0.0 },
                        "gap_p99_ms": tenth(p99 as f64 / 1000.0),
                        "gap_max_ms": tenth(window.last().copied().unwrap_or(0) as f64 / 1000.0),
                        "qp_floor": c.qp_floor.load(Ordering::Relaxed),
                    });
                    prev = (cap, enc, bytes, lat);
                    if let Ok(Ok(stats)) = tokio::time::timeout(STATS_TIMEOUT, room.get_stats()).await {
                        if let Some(net) = read_net(&stats.publisher_stats) {
                            if let Some(before) = &prev_net {
                                add_net(&mut line, before, &net);
                            }
                            prev_net = Some(net);
                        }
                    }
                    emit(line);
                }
                if let Some(max_height) = change_to {
                    let next = Config { max_height, kbps: rate.kbps(), ..current.clone() };
                    let previous = Config { kbps: rate.kbps(), ..current.clone() };
                    let replaced = tokio::task::block_in_place(|| resize(handle, next.clone(), previous, &source));
                    let (new_handle, resized) = match replaced {
                        Ok(Some(replaced)) => replaced,
                        ended => {
                            if matches!(ended, Ok(None)) {
                                emit(json!({ "event": "source-closed" }));
                            }
                            let _ = room.close().await;
                            ended?;
                            emit(json!({ "event": "stopped" }));
                            return Ok(());
                        }
                    };
                    handle = new_handle;
                    if resized {
                        current = next;
                        emit(json!({ "event": "resolution", "width": handle.width, "height": handle.height }));
                    } else {
                        ladder.stay_at(current.max_height);
                    }
                    ctl = handle.ctl.clone();
                    // The new pipeline counts from zero.
                    prev = (0, 0, 0, 0);
                    gaps.clear();
                    stall = Stall::default();
                    last_stats = Instant::now();
                }
            }
            line = stdin.next_line() => {
                // EOF (the parent went away) or an explicit "stop".
                match line {
                    Ok(Some(l)) if l.trim() == "stop" => break,
                    Ok(Some(l)) => {
                        // "kbps N": the share panel's bitrate limit.
                        if let Some(v) = l.trim().strip_prefix("kbps ").and_then(|v| v.parse::<u32>().ok()) {
                            rate.set_limit(v);
                            ctl.kbps.store(rate.kbps(), Ordering::Relaxed);
                        }
                    }
                    _ => break,
                }
            }
            ev = events.recv() => {
                match ev {
                    Some(RoomEvent::Disconnected { reason }) => {
                        emit(json!({ "event": "disconnected", "reason": format!("{reason:?}") }));
                        break;
                    }
                    None => break,
                    _ => {}
                }
            }
        }
    }
    if stalled {
        // The pipeline thread may be stuck inside the encoder, so it is not joined: exiting ends it.
        ctl.stop.store(true, Ordering::Relaxed);
        let _ = room.close().await;
        return Err(anyhow!("the encoder stopped responding"));
    }
    let exit = handle.stop();
    if matches!(exit, Ok(Exit::SourceClosed)) {
        emit(json!({ "event": "source-closed" }));
    }
    let _ = room.close().await;
    exit?;
    emit(json!({ "event": "stopped" }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_limit_does_not_jump_past_the_estimate() {
        let mut rate = Rate::new(8000);
        assert_eq!(rate.kbps(), START_KBPS);
        rate.set_limit(8500);
        assert_eq!(rate.kbps(), START_KBPS);
        rate.set_estimate(2_600_000);
        assert_eq!(rate.kbps(), 2392);
        rate.set_limit(10_000);
        assert_eq!(rate.kbps(), 2392);
    }

    #[test]
    fn the_limit_caps_the_estimate_both_ways() {
        let mut rate = Rate::new(4000);
        assert_eq!(rate.kbps(), 4000);
        rate.set_estimate(20_000_000);
        assert_eq!(rate.kbps(), 4000);
        rate.set_limit(10_000);
        assert_eq!(rate.kbps(), 10_000);
        rate.set_limit(3000);
        assert_eq!(rate.kbps(), 3000);
        rate.set_estimate(100_000);
        assert_eq!(rate.kbps(), MIN_KBPS);
        rate.set_limit(0);
        assert_eq!(rate.kbps(), MIN_KBPS);
    }

    #[test]
    fn a_fed_encoder_without_output_is_stalled() {
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let mut stall = Stall::default();
        assert!(!stall.observe(at(0), 60, 60));
        for s in 1..6 {
            assert!(!stall.observe(at(s), 60 + s * 60, 60), "second {s}");
        }
        assert!(stall.observe(at(6), 420, 60));
    }

    #[test]
    fn a_static_or_slowly_changing_screen_is_not_stalled() {
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let mut stall = Stall::default();
        for s in 0..30 {
            assert!(!stall.observe(at(s), 10, 10));
        }
        // A few frames held inside the encoder, then nothing new.
        for s in 30..60 {
            assert!(!stall.observe(at(s), 13, 10));
        }
        assert!(!stall.observe(at(60), 14, 12));
    }

    #[test]
    fn output_resets_the_stall_clock() {
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let mut stall = Stall::default();
        for s in 1..40 {
            assert!(!stall.observe(at(s), s * 60, s));
        }
    }

    /// Feeds the same second `n` times; the changes it asked for, with the second each came at.
    fn run_for(ladder: &mut Ladder, n: u32, target: u32, sent: f64) -> Vec<(u32, u32)> {
        (1..=n).filter_map(|s| ladder.tick(target, sent).map(|h| (s, h))).collect()
    }

    fn full_hd() -> Ladder {
        Ladder::new(0, 1920, 1080, 60)
    }

    #[test]
    fn a_busy_picture_on_a_low_rate_steps_down_once_settled() {
        let mut ladder = full_hd();
        assert_eq!(run_for(&mut ladder, 60, 3000, 4800.0), vec![(11, 720)]);
    }

    #[test]
    fn a_still_screen_on_a_low_rate_stays_at_full_size() {
        let mut ladder = full_hd();
        assert!(run_for(&mut ladder, 60, 2400, 90.0).is_empty());
    }

    #[test]
    fn a_good_rate_never_steps_down() {
        let mut ladder = full_hd();
        assert!(run_for(&mut ladder, 60, 4500, 4900.0).is_empty());
    }

    #[test]
    fn short_busy_moments_are_ignored() {
        let mut ladder = full_hd();
        run_for(&mut ladder, 15, 3000, 100.0);
        for _ in 0..20 {
            assert!(run_for(&mut ladder, 2, 3000, 4800.0).is_empty());
            assert!(run_for(&mut ladder, 1, 3000, 100.0).is_empty());
        }
    }

    #[test]
    fn it_goes_back_up_when_the_rate_recovers() {
        let mut ladder = full_hd();
        run_for(&mut ladder, 11, 3000, 4800.0);
        // Not enough margin above the 4500 the full size needs.
        assert!(run_for(&mut ladder, 40, 5800, 5800.0).is_empty());
        assert_eq!(run_for(&mut ladder, 40, 5900, 5900.0), vec![(10, 0)]);
    }

    #[test]
    fn it_goes_back_up_after_a_long_calm() {
        let mut ladder = full_hd();
        run_for(&mut ladder, 11, 3000, 4800.0);
        assert!(run_for(&mut ladder, 19, 3000, 200.0).is_empty());
        assert_eq!(run_for(&mut ladder, 1, 3000, 200.0), vec![(1, 0)]);
    }

    #[test]
    fn sizes_follow_the_source() {
        let heights = |l: &Ladder| l.rungs.iter().map(|r| (r.max_height, r.min_kbps)).collect::<Vec<_>>();
        assert_eq!(heights(&full_hd()), vec![(0, 4500), (720, 2000)]);
        assert_eq!(heights(&Ladder::new(0, 2560, 1440, 60)), vec![(0, 8000), (1080, 4500), (720, 2000)]);
        assert_eq!(heights(&Ladder::new(0, 1920, 1080, 30)), vec![(0, 2250), (720, 1000)]);
        assert_eq!(Ladder::new(720, 1280, 720, 60).rungs.len(), 1);
        assert_eq!(Ladder::new(0, 1266, 752, 60).rungs.len(), 1);
    }

    #[test]
    fn a_size_that_fails_to_start_ends_the_changes() {
        let mut ladder = full_hd();
        run_for(&mut ladder, 11, 3000, 4800.0);
        ladder.stay_at(0);
        assert!(run_for(&mut ladder, 60, 3000, 4800.0).is_empty());
    }

    #[test]
    fn network_stats_report_the_change_between_samples() {
        let before = Net { sent: 1000, lost: 5, nack: 2, pli: 1, ..Default::default() };
        let after = Net { sent: 1200, lost: 9, nack: 5, pli: 1, send_delay_s: 0.4, rtt_s: Some(0.0231), ..Default::default() };
        let mut line = json!({});
        add_net(&mut line, &before, &after);
        assert_eq!(line["loss_pct"], 2.0);
        assert_eq!(line["nack"], 3);
        assert_eq!(line["pli"], 0);
        assert_eq!(line["send_delay_ms"], 2.0);
        assert_eq!(line["rtt_ms"], 23.0);
        assert!(line.get("available_kbps").is_none());
    }
}
