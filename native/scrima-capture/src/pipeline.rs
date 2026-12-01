// Windows Graphics Capture -> D3D11 video processor (BGRA -> NV12 on the GPU,
// scaled and tagged BT.709) -> hardware H.264 Media Foundation encoder.
// Frames come out as Annex-B access units (AUD, SPS/PPS before every IDR).

use anyhow::{anyhow, Result};
use std::collections::VecDeque;
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use windows::core::{factory, Interface, VARIANT};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{BOOL, HMODULE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextW, IsIconic, IsWindow, IsWindowVisible};

const POOL: usize = 8;
/// Captured frames in a row that may fail to be converted before the share is given up.
const MAX_CAPTURE_FAILURES: u32 = 60;
const MAX_GAP_SAMPLES: usize = 4096;
/// Below this a window isn't restarted onto (AMD's encoder refuses very small pictures).
const MIN_RESTART: (u32, u32) = (320, 180);
const VENDOR_AMD: u32 = 0x1002;

fn pack(a: &IMFAttributes, key: &windows::core::GUID, hi: u32, lo: u32) -> windows::core::Result<()> {
    unsafe { a.SetUINT64(key, ((hi as u64) << 32) | lo as u64) }
}

struct SendBox<T>(T);
unsafe impl<T> Send for SendBox<T> {}
impl<T> SendBox<T> {
    fn get(&self) -> &T {
        &self.0
    }
}

#[derive(Clone, Debug)]
pub enum Source {
    /// The monitor containing this point (virtual-desktop pixels).
    Monitor { x: i32, y: i32 },
    Window(isize),
}

#[derive(Clone, Debug)]
pub struct Config {
    pub source: Source,
    /// 0 keeps the capture height; otherwise the output is scaled to this
    /// height (aspect kept, never upscaled).
    pub max_height: u32,
    pub fps: u32,
    pub kbps: u32,
}

pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub ts_us: i64,
    pub key: bool,
}

#[derive(Default)]
pub struct Counters {
    pub captured: AtomicU64,
    pub dropped_rate: AtomicU64,
    pub dropped_mailbox: AtomicU64,
    pub encoded: AtomicU64,
    pub keyframes: AtomicU64,
    pub bytes: AtomicU64,
    pub lat_us_sum: AtomicU64,
    pub lat_us_max: AtomicU64,
    /// The quantizer floor in force (0 where it isn't managed): higher means a coarser picture.
    pub qp_floor: AtomicU32,
    /// Capture-time distance between consecutive encoded frames, drained by whoever reports it.
    pub gaps_us: Mutex<Vec<u32>>,
}

pub struct Ctl {
    pub stop: AtomicBool,
    pub force_key: AtomicBool,
    pub kbps: AtomicU32,
    pub source_closed: AtomicBool,
    pub capture_failures: AtomicU32,
    pub counters: Counters,
}

/// Why the pipeline ended without an error.
#[derive(Debug, PartialEq)]
pub enum Exit {
    Stopped,
    /// The shared window was closed, or the shared monitor went away.
    SourceClosed,
}

pub struct Handle {
    pub ctl: Arc<Ctl>,
    pub width: u32,
    pub height: u32,
    pub encoder: String,
    thread: Option<std::thread::JoinHandle<Result<Exit>>>,
}

impl Handle {
    /// True once the pipeline thread has ended, on its own or not; `stop` tells why.
    pub fn is_finished(&self) -> bool {
        self.thread.as_ref().map_or(true, |t| t.is_finished())
    }

    pub fn stop(mut self) -> Result<Exit> {
        self.ctl.stop.store(true, Ordering::Relaxed);
        match self.thread.take() {
            Some(t) => t.join().map_err(|_| anyhow!("pipeline thread panicked"))?,
            None => Ok(Exit::Stopped),
        }
    }
}

struct Frame {
    tex: usize,
    ts: i64,
    at: Instant,
}

pub fn find_window(needle: &str) -> Option<HWND> {
    struct Ctx {
        needle: String,
        found: Option<HWND>,
    }
    unsafe extern "system" fn cb(h: HWND, l: LPARAM) -> BOOL {
        let ctx = &mut *(l.0 as *mut Ctx);
        if IsWindowVisible(h).as_bool() {
            let mut buf = [0u16; 256];
            let n = GetWindowTextW(h, &mut buf) as usize;
            if String::from_utf16_lossy(&buf[..n]).to_lowercase().contains(&ctx.needle) {
                ctx.found = Some(h);
                return false.into();
            }
        }
        true.into()
    }
    let mut ctx = Ctx { needle: needle.to_lowercase(), found: None };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.found
}

fn capture_item(source: &Source) -> Result<GraphicsCaptureItem> {
    unsafe {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        Ok(match source {
            Source::Monitor { x, y } => {
                let hmon = MonitorFromPoint(POINT { x: *x, y: *y }, MONITOR_DEFAULTTOPRIMARY);
                interop.CreateForMonitor(hmon)?
            }
            Source::Window(h) => interop.CreateForWindow(HWND(*h as *mut _))?,
        })
    }
}

fn even(v: u32) -> u32 {
    (v & !1).max(2)
}

/// The encode size for a capture of `cw` x `ch`.
fn output_size(cw: u32, ch: u32, max_height: u32) -> (u32, u32) {
    if max_height == 0 || ch <= max_height {
        return (even(cw), even(ch));
    }
    let h = even(max_height);
    let w = even((cw as u64 * h as u64 / ch as u64) as u32);
    (w, h)
}

/// Nearest-rank percentile (sorts the samples); 0 when there are none.
pub fn percentile(samples: &mut [u32], pct: u32) -> u32 {
    if samples.is_empty() {
        return 0;
    }
    samples.sort_unstable();
    let rank = (samples.len() * pct as usize).div_ceil(100).max(1);
    samples[rank - 1]
}

/// The bitrate to ask an encoder for so that it emits `kbps`. AMD's sizes frames as if the stream
/// ran at 30 fps (measured: at 60 fps it emits ~2.1x the requested rate), so above 30 fps the
/// parameter is scaled down. Other vendors get the requested rate.
fn encoder_kbps(vendor: u32, kbps: u32, fps: u32) -> u32 {
    let scale = if vendor == VENDOR_AMD { 30.0 / fps.max(30) as f64 } else { 1.0 };
    ((kbps as f64 * scale).round() as u32).max(300)
}

/// "VEN_1002" -> 0x1002, the form Media Foundation reports a hardware encoder's vendor in.
fn parse_vendor_id(text: &str) -> Option<u32> {
    let upper = text.trim().to_ascii_uppercase();
    u32::from_str_radix(upper.strip_prefix("VEN_")?.get(..4)?, 16).ok()
}

#[derive(Clone, Copy)]
struct Limits {
    /// Excess, in seconds of the requested rate, that passes without any reaction.
    free_s: f64,
    /// The floor as soon as the excess is past that, and how fast it climbs beyond.
    base: f64,
    per_s: f64,
    cap: f64,
    /// How fast the floor comes back down, in steps per second.
    release_per_s: f64,
    /// Share of the requested rate that counts as on budget.
    headroom: f64,
}

const LIMITS: Limits = Limits { free_s: 0.05, base: 30.0, per_s: 100.0, cap: 44.0, release_per_s: 60.0, headroom: 1.2 };
/// The most excess remembered, in seconds of the requested rate.
const MAX_DEBT_S: f64 = 1.0;
/// With no new frame for this long, a picture left coarse is encoded again so it sharpens.
const REFINE_AFTER: Duration = Duration::from_millis(100);

/// Holds the output near the requested rate where AMD's encoder doesn't: in busy scenes it sends
/// far more than asked and ignores the rate-control settings meant to stop it, but it does obey a
/// floor on the quantizer. That floor rises while the output runs ahead of the rate.
struct Governor {
    limits: Limits,
    /// The encoder's own floor, which is never gone below.
    own_floor: u32,
    floor: f64,
    applied: u32,
    debt_bits: f64,
    last_ts: Option<i64>,
}

impl Governor {
    fn new(limits: Limits, own_floor: u32) -> Self {
        Governor { limits, own_floor, floor: own_floor as f64, applied: own_floor, debt_bits: 0.0, last_ts: None }
    }

    /// Call before giving the encoder the frame taken at `ts` (100 ns units); returns the floor to
    /// set when it changes. Time is what pays the excess off, so a screen that rarely changes
    /// isn't held to a per-frame share of the rate.
    fn before_frame(&mut self, ts: i64, kbps: u32) -> Option<u32> {
        let l = self.limits;
        let target = kbps as f64 * 1000.0;
        let seconds = self.last_ts.replace(ts).map_or(0.0, |last| (ts - last).max(0) as f64 / 1e7);
        self.debt_bits = (self.debt_bits - target * l.headroom * seconds).max(0.0);
        let late = self.debt_bits / target - l.free_s;
        let own = self.own_floor as f64;
        let wanted = if late > 0.0 { (l.base + late * l.per_s).min(l.cap).max(own) } else { own };
        self.floor = wanted.max(self.floor - l.release_per_s * seconds);
        let floor = self.floor.round() as u32;
        (floor != self.applied).then(|| {
            self.applied = floor;
            floor
        })
    }

    fn after_frame(&mut self, bytes: usize, kbps: u32) {
        self.debt_bits = (self.debt_bits + bytes as f64 * 8.0).min(kbps as f64 * 1000.0 * MAX_DEBT_S);
    }

    /// The last frame was encoded with a raised floor.
    fn is_coarse(&self) -> bool {
        self.applied > self.own_floor
    }
}

struct Encoder {
    transform: IMFTransform,
    api: ICodecAPI,
    name: String,
    vendor: u32,
}

#[derive(Clone, Copy)]
struct Format {
    width: u32,
    height: u32,
    fps: u32,
    kbps: u32,
}

unsafe fn attribute_string(a: &IMFActivate, key: &windows::core::GUID) -> Option<String> {
    let mut buf = [0u16; 256];
    let mut len = 0u32;
    a.GetString(key, &mut buf, Some(&mut len)).ok()?;
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

/// The first hardware H.264 encoder that accepts this device and format, trying the ones made by
/// the capture adapter's vendor first: with two GPUs the list also holds the other one's encoder.
unsafe fn open_encoder(mgr: &IMFDXGIDeviceManager, adapter_vendor: u32, format: Format) -> Result<Encoder> {
    let mut acts: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    let out_info = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
    MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
        None,
        Some(&out_info),
        &mut acts,
        &mut count,
    )?;
    // Take ownership of every entry, then free the array itself.
    let mut list: Vec<(u32, IMFActivate)> = Vec::new();
    for i in 0..count as usize {
        if let Some(act) = std::ptr::read(acts.add(i)) {
            let vendor = attribute_string(&act, &MFT_ENUM_HARDWARE_VENDOR_ID_Attribute)
                .and_then(|v| parse_vendor_id(&v))
                .unwrap_or(adapter_vendor);
            list.push((vendor, act));
        }
    }
    CoTaskMemFree(Some(acts as *const _));
    if list.is_empty() {
        return Err(anyhow!("no hardware H.264 encoder MFT"));
    }
    list.sort_by_key(|(vendor, _)| *vendor != adapter_vendor);

    let mut rejected = Vec::new();
    for (vendor, act) in list {
        let name = attribute_string(&act, &MFT_FRIENDLY_NAME_Attribute).unwrap_or_default();
        match configure_encoder(&act, mgr, vendor, format) {
            Ok((transform, api)) => return Ok(Encoder { transform, api, name, vendor }),
            Err(e) => {
                eprintln!("encoder '{name}' rejected: {e:#}");
                rejected.push(format!("{name}: {e}"));
                let _ = act.ShutdownObject();
            }
        }
    }
    Err(anyhow!("no hardware H.264 encoder accepted the configuration ({})", rejected.join("; ")))
}

unsafe fn configure_encoder(
    act: &IMFActivate,
    mgr: &IMFDXGIDeviceManager,
    vendor: u32,
    format: Format,
) -> Result<(IMFTransform, ICodecAPI)> {
    let Format { width: w, height: h, fps, kbps } = format;
    let transform: IMFTransform = act.ActivateObject()?;
    let attrs = transform.GetAttributes()?;
    attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
    transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, mgr.as_raw() as usize)?;

    let rate = encoder_kbps(vendor, kbps, fps);
    let otype = MFCreateMediaType()?;
    otype.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
    otype.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
    otype.SetUINT32(&MF_MT_AVG_BITRATE, rate * 1000)?;
    pack(&otype, &MF_MT_FRAME_SIZE, w, h)?;
    pack(&otype, &MF_MT_FRAME_RATE, fps, 1)?;
    pack(&otype, &MF_MT_PIXEL_ASPECT_RATIO, 1, 1)?;
    otype.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
    otype.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32)?;
    let _ = otype.SetUINT32(&MF_MT_MPEG2_LEVEL, if w * h > 1920 * 1088 { 51 } else if fps > 30 { 42 } else { 40 });
    transform.SetOutputType(0, &otype, 0)?;

    let itype = MFCreateMediaType()?;
    itype.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
    itype.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
    pack(&itype, &MF_MT_FRAME_SIZE, w, h)?;
    pack(&itype, &MF_MT_FRAME_RATE, fps, 1)?;
    pack(&itype, &MF_MT_PIXEL_ASPECT_RATIO, 1, 1)?;
    itype.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
    let _ = itype.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
    let _ = itype.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
    let _ = itype.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
    let _ = itype.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
    transform.SetInputType(0, &itype, 0)?;

    let api: ICodecAPI = transform.cast()?;
    let set = |key: &windows::core::GUID, v: VARIANT, label: &str| {
        if let Err(e) = api.SetValue(key, &v) {
            eprintln!("codec api {label} rejected: {e}");
        }
    };
    // AMD only: low-latency mode (and MF_LOW_LATENCY) makes its encoder take one frame at a time
    // with ~30 ms of round trip, 34 fps at 1080p60; without it 2-3 frames are in flight and it holds
    // 60. Elsewhere it stays on, so the encoder doesn't queue frames before emitting them.
    set(&CODECAPI_AVLowLatencyMode, VARIANT::from(vendor != VENDOR_AMD), "low-latency");
    // Peak-constrained VBR: AMD's encoder sizes CBR frames as if the stream
    // were 30 fps and overshoots ~2x at 60; VBR with a hard peak holds the cap.
    set(&CODECAPI_AVEncCommonRateControlMode, VARIANT::from(eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32), "rate-control");
    set(&CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(rate * 1000), "bitrate");
    set(&CODECAPI_AVEncCommonMaxBitRate, VARIANT::from(rate * 1100), "max-bitrate");
    set(&CODECAPI_AVEncMPVDefaultBPictureCount, VARIANT::from(0u32), "no B-frames");
    set(&CODECAPI_AVEncMPVGOPSize, VARIANT::from(fps * 10), "GOP");
    set(&CODECAPI_AVEncCommonQualityVsSpeed, VARIANT::from(35u32), "quality-vs-speed");

    transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0)?;
    transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
    transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
    Ok((transform, api))
}

pub fn probe_size(cfg: &Config) -> Result<(u32, u32)> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _ = RoInitialize(RO_INIT_MULTITHREADED);
    }
    let size = capture_item(&cfg.source)?.Size()?;
    Ok(output_size(size.Width as u32, size.Height as u32, cfg.max_height))
}

/// Whether a new pipeline could start on this source now. A minimized or tiny window is a size
/// the encoder refuses; a running pipeline just waits it out.
pub fn can_start(cfg: &Config) -> bool {
    if let Source::Window(h) = cfg.source {
        if unsafe { IsIconic(HWND(h as *mut _)) }.as_bool() {
            return false;
        }
    }
    probe_size(cfg).is_ok_and(|(w, h)| w >= MIN_RESTART.0 && h >= MIN_RESTART.1)
}

pub fn start(cfg: Config, sink: Box<dyn FnMut(EncodedFrame) + Send>) -> Result<Handle> {
    let ctl = Arc::new(Ctl {
        stop: AtomicBool::new(false),
        force_key: AtomicBool::new(true),
        kbps: AtomicU32::new(cfg.kbps),
        source_closed: AtomicBool::new(false),
        capture_failures: AtomicU32::new(0),
        counters: Counters::default(),
    });
    let (tx, rx) = std::sync::mpsc::channel::<Result<(u32, u32, String)>>();
    let ctl2 = ctl.clone();
    let thread = std::thread::Builder::new().name("scrima-pipeline".into()).spawn(move || {
        let tx2 = tx.clone();
        let r = unsafe { run(cfg, sink, ctl2, tx) };
        if let Err(e) = &r {
            let _ = tx2.send(Err(anyhow!("{e:#}")));
        }
        r
    })?;
    match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok((width, height, encoder))) => Ok(Handle { ctl, width, height, encoder, thread: Some(thread) }),
        Ok(Err(e)) => Err(e),
        Err(_) => Err(anyhow!("pipeline did not start in time")),
    }
}

unsafe fn run(
    cfg: Config,
    mut sink: Box<dyn FnMut(EncodedFrame) + Send>,
    ctl: Arc<Ctl>,
    ready: std::sync::mpsc::Sender<Result<(u32, u32, String)>>,
) -> Result<Exit> {
    crate::tuning::boost_thread();
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    let _ = RoInitialize(RO_INIT_MULTITHREADED);
    MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
    let fps = cfg.fps.clamp(1, 120);

    // ---- D3D11 device
    let mut device: Option<ID3D11Device> = None;
    let mut ctx: Option<ID3D11DeviceContext> = None;
    D3D11CreateDevice(
        None,
        D3D_DRIVER_TYPE_HARDWARE,
        HMODULE::default(),
        D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        None,
        D3D11_SDK_VERSION,
        Some(&mut device),
        None,
        Some(&mut ctx),
    )?;
    let device = device.ok_or_else(|| anyhow!("no d3d11 device"))?;
    let ctx = ctx.ok_or_else(|| anyhow!("no d3d11 context"))?;
    let _ = device.cast::<ID3D11Multithread>()?.SetMultithreadProtected(true);

    // ---- capture
    let item = capture_item(&cfg.source)?;
    let size = item.Size()?;
    let (w, h) = output_size(size.Width as u32, size.Height as u32, cfg.max_height);

    let closed = ctl.clone();
    item.Closed(&TypedEventHandler::<GraphicsCaptureItem, windows::core::IInspectable>::new(move |_, _| {
        closed.source_closed.store(true, Ordering::Relaxed);
        Ok(())
    }))?;

    let dxgi: IDXGIDevice = device.cast()?;
    let adapter_vendor = dxgi.GetAdapter()?.GetDesc()?.VendorId;
    let _ = dxgi.SetGPUThreadPriority(7);
    let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?;
    let winrt_dev: IDirect3DDevice = inspectable.cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &winrt_dev,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        4,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let _ = session.SetIsCursorCaptureEnabled(true);
    let _ = session.SetIsBorderRequired(false);
    let _ = session.SetMinUpdateInterval(windows::Foundation::TimeSpan { Duration: 10_000_000 / 240 });

    // ---- GPU BGRA -> NV12
    let vdev: ID3D11VideoDevice = device.cast()?;
    let vctx: ID3D11VideoContext = ctx.cast()?;
    let cdesc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
        InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        InputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
        InputWidth: size.Width as u32,
        InputHeight: size.Height as u32,
        OutputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
        OutputWidth: w,
        OutputHeight: h,
        Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
    };
    let venum = vdev.CreateVideoProcessorEnumerator(&cdesc)?;
    let vp = vdev.CreateVideoProcessor(&venum, 0)?;
    // Input: full-range RGB. Output: BT.709, limited range (matches the tags
    // written on the encoder's input type, so players decode the same colors).
    let cs_in = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 };
    let cs_out = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: (1 << 2) | (1 << 4) };
    vctx.VideoProcessorSetStreamColorSpace(&vp, 0, &cs_in);
    vctx.VideoProcessorSetOutputColorSpace(&vp, &cs_out);

    let mut nv12: Vec<ID3D11Texture2D> = Vec::new();
    let mut nv12_views: Vec<ID3D11VideoProcessorOutputView> = Vec::new();
    for _ in 0..POOL {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut tex: Option<ID3D11Texture2D> = None;
        device.CreateTexture2D(&desc, None, Some(&mut tex))?;
        let tex = tex.ok_or_else(|| anyhow!("nv12 texture"))?;
        let odesc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
            },
        };
        let mut view: Option<ID3D11VideoProcessorOutputView> = None;
        vdev.CreateVideoProcessorOutputView(&tex, &venum, &odesc, Some(&mut view))?;
        nv12.push(tex);
        nv12_views.push(view.ok_or_else(|| anyhow!("nv12 view"))?);
    }

    // ---- hardware H.264 MFT
    let mut token = 0u32;
    let mut mgr: Option<IMFDXGIDeviceManager> = None;
    MFCreateDXGIDeviceManager(&mut token, &mut mgr)?;
    let mgr = mgr.ok_or_else(|| anyhow!("dxgi manager"))?;
    mgr.ResetDevice(&device, token)?;

    let kbps = cfg.kbps.max(500);
    let Encoder { transform, api, name: encoder_name, vendor } =
        open_encoder(&mgr, adapter_vendor, Format { width: w, height: h, fps, kbps })?;

    // ---- capture callback: scale/convert on the GPU, hand over the newest frame
    let mailbox: Arc<(Mutex<Option<Frame>>, Condvar)> = Arc::new((Mutex::new(None), Condvar::new()));
    let next_tex = Arc::new(AtomicUsize::new(0));
    let next_ts = Arc::new(Mutex::new(i64::MIN));
    let last_size = Arc::new(Mutex::new((size.Width, size.Height)));
    let interval = 10_000_000i64 / fps as i64;
    let on_frame = {
        let ctl = ctl.clone();
        let mailbox = mailbox.clone();
        let nv12_views = nv12_views.clone();
        let vctx = vctx.clone();
        let vdev = vdev.clone();
        let venum = venum.clone();
        let vp = vp.clone();
        let winrt_box = SendBox(winrt_dev.clone());
        move |p: &Direct3D11CaptureFramePool| -> windows::core::Result<()> {
            let Ok(frame) = p.TryGetNextFrame() else { return Ok(()) };
            let ts = frame.SystemRelativeTime()?.Duration;
            ctl.counters.captured.fetch_add(1, Ordering::Relaxed);
            {
                let mut next = next_ts.lock().unwrap();
                if *next == i64::MIN {
                    *next = ts;
                }
                if ts < *next - interval / 4 {
                    ctl.counters.dropped_rate.fetch_add(1, Ordering::Relaxed);
                    return Ok(());
                }
                *next += interval;
                if ts - *next > interval * 2 {
                    *next = ts + interval;
                }
            }
            let content = frame.ContentSize()?;
            {
                // A resized window: the pool's buffers are the old size.
                let mut last = last_size.lock().unwrap();
                if (content.Width, content.Height) != *last && content.Width > 0 && content.Height > 0 {
                    *last = (content.Width, content.Height);
                    let _ = p.Recreate(winrt_box.get(), DirectXPixelFormat::B8G8R8A8UIntNormalized, 4, content);
                }
            }
            let surface = frame.Surface()?;
            let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
            let src: ID3D11Texture2D = access.GetInterface()?;
            let idx = next_tex.fetch_add(1, Ordering::Relaxed) % POOL;
            let idesc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: 0 },
                },
            };
            let mut iv: Option<ID3D11VideoProcessorInputView> = None;
            unsafe {
                vdev.CreateVideoProcessorInputView(&src, &venum, &idesc, Some(&mut iv))?;
                let rect = RECT { left: 0, top: 0, right: content.Width, bottom: content.Height };
                vctx.VideoProcessorSetStreamSourceRect(&vp, 0, true, Some(&rect));
                let mut stream = [D3D11_VIDEO_PROCESSOR_STREAM {
                    Enable: true.into(),
                    pInputSurface: ManuallyDrop::new(iv),
                    ..Default::default()
                }];
                let converted = vctx.VideoProcessorBlt(&vp, &nv12_views[idx], 0, &stream);
                // The field is never dropped by itself, and a view left behind keeps its
                // texture and the whole device alive.
                ManuallyDrop::drop(&mut stream[0].pInputSurface);
                converted?;
            }
            let (m, cv) = &*mailbox;
            let mut g = m.lock().unwrap();
            if g.is_some() {
                ctl.counters.dropped_mailbox.fetch_add(1, Ordering::Relaxed);
            }
            *g = Some(Frame { tex: idx, ts, at: Instant::now() });
            cv.notify_one();
            Ok(())
        }
    };
    let handler = {
        let ctl = ctl.clone();
        TypedEventHandler::<Direct3D11CaptureFramePool, windows::core::IInspectable>::new(move |p, _| {
            crate::tuning::boost_thread();
            let Some(p) = p.as_ref() else { return Ok(()) };
            match on_frame(p) {
                Ok(()) => ctl.capture_failures.store(0, Ordering::Relaxed),
                Err(e) => {
                    if ctl.capture_failures.fetch_add(1, Ordering::Relaxed) == 0 {
                        eprintln!("capture frame failed: {e}");
                    }
                }
            }
            Ok(())
        })
    };
    pool.FrameArrived(&handler)?;
    session.StartCapture()?;
    let _ = ready.send(Ok((w, h, encoder_name)));

    // ---- encoder loop (this thread)
    let events: IMFMediaEventGenerator = transform.cast()?;
    let info = transform.GetOutputStreamInfo(0)?;
    let provides = info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0;
    let mut credits = 0u32;
    let mut inflight: VecDeque<(i64, Instant)> = VecDeque::new();
    let frame_dur = 10_000_000i64 / fps as i64;
    let mut cur_kbps = kbps;
    // Only AMD's encoder was seen to need it (and to obey it).
    let mut governor = (vendor == VENDOR_AMD).then(|| {
        let own = api.GetValue(&CODECAPI_AVEncVideoMinQP).ok().and_then(|v| u32::try_from(&v).ok());
        Governor::new(LIMITS, own.unwrap_or(0))
    });
    // The frame last given to the encoder: its texture, its timestamp and when.
    let mut submitted: Option<(usize, i64, Instant)> = None;
    let window = match cfg.source {
        Source::Window(h) => Some(HWND(h as *mut _)),
        Source::Monitor { .. } => None,
    };
    let mut health = Instant::now();
    let mut last_out_ts: Option<i64> = None;
    let result: Result<Exit> = (|| {
        while !ctl.stop.load(Ordering::Relaxed) {
            if ctl.source_closed.load(Ordering::Relaxed) {
                return Ok(Exit::SourceClosed);
            }
            // A lost device or a closed window makes frames stop arriving without any call failing.
            if health.elapsed() >= Duration::from_millis(250) {
                health = Instant::now();
                if window.is_some_and(|h| !IsWindow(h).as_bool()) {
                    return Ok(Exit::SourceClosed);
                }
                device.GetDeviceRemovedReason().map_err(|e| anyhow!("graphics device lost: {e}"))?;
                if ctl.capture_failures.load(Ordering::Relaxed) >= MAX_CAPTURE_FAILURES {
                    return Err(anyhow!("capture keeps failing"));
                }
            }
            if ctl.force_key.swap(false, Ordering::Relaxed) {
                let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32));
            }
            let want = ctl.kbps.load(Ordering::Relaxed).clamp(300, 100_000);
            if want != cur_kbps {
                cur_kbps = want;
                let rate = encoder_kbps(vendor, want, fps);
                let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &VARIANT::from(rate * 1000));
                let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &VARIANT::from(rate * 1100));
            }
            if credits > 0 {
                let mut f = mailbox.0.lock().unwrap().take();
                if f.is_none() && governor.as_ref().is_some_and(Governor::is_coarse) {
                    if let Some((tex, ts, at)) = submitted.filter(|(_, _, at)| at.elapsed() >= REFINE_AFTER) {
                        let ts = ts + (at.elapsed().as_nanos() / 100) as i64;
                        f = Some(Frame { tex, ts, at: Instant::now() });
                    }
                }
                if let Some(mut f) = f {
                    // A frame captured just before a repeated one was sent must still come after it.
                    if let Some((_, last, _)) = submitted {
                        f.ts = f.ts.max(last + 10_000);
                    }
                    submitted = Some((f.tex, f.ts, Instant::now()));
                    if let Some(floor) = governor.as_mut().and_then(|g| g.before_frame(f.ts, cur_kbps)) {
                        match api.SetValue(&CODECAPI_AVEncVideoMinQP, &VARIANT::from(floor)) {
                            Ok(()) => ctl.counters.qp_floor.store(floor, Ordering::Relaxed),
                            Err(e) => {
                                eprintln!("quantizer floor rejected, no longer managed: {e}");
                                governor = None;
                            }
                        }
                    }
                    let buf = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &nv12[f.tex], 0, false)?;
                    if let Ok(b2) = buf.cast::<IMF2DBuffer>() {
                        if let Ok(len) = b2.GetContiguousLength() {
                            let _ = buf.SetCurrentLength(len);
                        }
                    }
                    let sample = MFCreateSample()?;
                    sample.AddBuffer(&buf)?;
                    sample.SetSampleTime(f.ts)?;
                    sample.SetSampleDuration(frame_dur)?;
                    transform.ProcessInput(0, &sample, 0)?;
                    inflight.push_back((f.ts, f.at));
                    credits -= 1;
                    continue;
                }
            }
            match events.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                Ok(ev) => {
                    let t = ev.GetType()?;
                    if t == METransformNeedInput.0 as u32 {
                        credits += 1;
                    } else if t == METransformHaveOutput.0 as u32 {
                        let mut data = [MFT_OUTPUT_DATA_BUFFER::default()];
                        if !provides {
                            let s = MFCreateSample()?;
                            let b = MFCreateMemoryBuffer(info.cbSize.max(1 << 20))?;
                            s.AddBuffer(&b)?;
                            data[0].pSample = ManuallyDrop::new(Some(s));
                        }
                        let mut status = 0u32;
                        transform.ProcessOutput(0, &mut data, &mut status)?;
                        if let Some(sample) = ManuallyDrop::into_inner(std::mem::take(&mut data[0].pSample)) {
                            let cb = sample.ConvertToContiguousBuffer()?;
                            let mut p: *mut u8 = std::ptr::null_mut();
                            let mut len = 0u32;
                            cb.Lock(&mut p, None, Some(&mut len))?;
                            let bytes = std::slice::from_raw_parts(p, len as usize).to_vec();
                            cb.Unlock()?;
                            let key = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) == 1;
                            let ts = sample.GetSampleTime().unwrap_or(0);
                            let lat_us = inflight
                                .iter()
                                .position(|(t, _)| *t == ts)
                                .map(|i| inflight.remove(i).unwrap().1.elapsed().as_micros() as u64)
                                .unwrap_or(0);
                            while inflight.len() > 16 {
                                inflight.pop_front();
                            }
                            if let Some(g) = &mut governor {
                                g.after_frame(bytes.len(), cur_kbps);
                            }
                            let c = &ctl.counters;
                            c.encoded.fetch_add(1, Ordering::Relaxed);
                            c.bytes.fetch_add(len as u64, Ordering::Relaxed);
                            c.keyframes.fetch_add(key as u64, Ordering::Relaxed);
                            c.lat_us_sum.fetch_add(lat_us, Ordering::Relaxed);
                            c.lat_us_max.fetch_max(lat_us, Ordering::Relaxed);
                            if let Some(prev) = last_out_ts.replace(ts) {
                                let mut gaps = c.gaps_us.lock().unwrap();
                                if ts > prev && gaps.len() < MAX_GAP_SAMPLES {
                                    gaps.push(((ts - prev) / 10).min(u32::MAX as i64) as u32);
                                }
                            }
                            sink(EncodedFrame { data: bytes, width: w, height: h, ts_us: ts / 10, key });
                        }
                    } else if t == MEError.0 as u32 {
                        return Err(anyhow!("encoder reported an error: {:?}", ev.GetStatus()));
                    }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                    let (m, cv) = &*mailbox;
                    let g = m.lock().unwrap();
                    let _ = cv.wait_timeout(g, Duration::from_millis(1));
                }
                Err(e) => return Err(anyhow!("encoder stopped delivering events: {e}")),
            }
        }
        Ok(Exit::Stopped)
    })();

    let _ = session.Close();
    let _ = pool.Close();
    let _ = transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    let _ = transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    // Gives the hardware session back now: a resolution change opens another in the same process.
    if let Ok(shutdown) = transform.cast::<IMFShutdown>() {
        let _ = shutdown.Shutdown();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_uses_the_nearest_rank() {
        assert_eq!(percentile(&mut [], 99), 0);
        assert_eq!(percentile(&mut [7], 99), 7);
        let mut hundred: Vec<u32> = (1..=100).rev().collect();
        assert_eq!(percentile(&mut hundred, 50), 50);
        assert_eq!(percentile(&mut hundred, 99), 99);
        assert_eq!(percentile(&mut hundred, 100), 100);
    }

    #[test]
    fn only_amd_gets_the_30_fps_bitrate_correction() {
        assert_eq!(encoder_kbps(VENDOR_AMD, 8000, 60), 4000);
        assert_eq!(encoder_kbps(VENDOR_AMD, 8000, 30), 8000);
        assert_eq!(encoder_kbps(VENDOR_AMD, 8000, 24), 8000);
        assert_eq!(encoder_kbps(0x10DE, 8000, 60), 8000);
        assert_eq!(encoder_kbps(0x8086, 8000, 120), 8000);
        assert_eq!(encoder_kbps(VENDOR_AMD, 400, 60), 300);
    }

    #[test]
    fn vendor_ids_are_read_from_media_foundation_text() {
        assert_eq!(parse_vendor_id("VEN_1002"), Some(0x1002));
        assert_eq!(parse_vendor_id("ven_10de"), Some(0x10DE));
        assert_eq!(parse_vendor_id("1002"), None);
        assert_eq!(parse_vendor_id("VEN_"), None);
    }

    /// The time of frame `n` at `fps`, in 100 ns units.
    fn at(n: i64, fps: i64) -> i64 {
        n * 10_000_000 / fps
    }

    /// Bytes of one frame when `kbps` is spread over `fps` frames.
    fn share(kbps: u32, fps: u32) -> usize {
        (kbps * 1000 / 8 / fps) as usize
    }

    #[test]
    fn output_on_budget_keeps_the_encoders_own_floor() {
        let mut g = Governor::new(LIMITS, 18);
        for n in 0..600 {
            assert_eq!(g.before_frame(at(n, 60), 4000), None, "frame {n}");
            g.after_frame(share(4000, 60), 4000);
        }
        assert!(!g.is_coarse());
    }

    #[test]
    fn a_rarely_changing_screen_is_not_penalised() {
        let mut g = Governor::new(LIMITS, 18);
        // One 100 KB frame a second is 0.8 Mbps: well under the 4 Mbps asked.
        for n in 0..30 {
            assert_eq!(g.before_frame(at(n, 1), 4000), None, "frame {n}");
            g.after_frame(100_000, 4000);
        }
    }

    #[test]
    fn a_huge_frame_raises_the_floor_up_to_the_cap() {
        let mut g = Governor::new(LIMITS, 18);
        g.before_frame(0, 4000);
        g.after_frame(800_000, 4000);
        assert_eq!(g.before_frame(at(1, 60), 4000), Some(LIMITS.cap as u32));
        assert!(g.is_coarse());
    }

    #[test]
    fn a_small_excess_raises_it_less() {
        let mut g = Governor::new(LIMITS, 18);
        g.before_frame(0, 4000);
        // 40 KB is 80 ms of the rate: about 10 ms past the free burst once a frame time paid some off.
        g.after_frame(40_000, 4000);
        let floor = g.before_frame(at(1, 60), 4000).unwrap();
        assert!(floor >= LIMITS.base as u32 && floor < LIMITS.base as u32 + 5, "{floor}");
    }

    #[test]
    fn the_floor_comes_down_gradually_and_ends_at_the_encoders_own() {
        let mut g = Governor::new(LIMITS, 18);
        g.before_frame(0, 4000);
        g.after_frame(800_000, 4000);
        let mut last = g.before_frame(at(1, 60), 4000).unwrap();
        for n in 2..200 {
            if let Some(floor) = g.before_frame(at(n, 60), 4000) {
                assert!(floor < last && last - floor <= 2, "{last} -> {floor}");
                last = floor;
            }
            g.after_frame(1000, 4000);
        }
        assert_eq!(last, 18);
        assert!(!g.is_coarse());
    }

    #[test]
    fn a_long_pause_clears_it_at_once() {
        let mut g = Governor::new(LIMITS, 18);
        g.before_frame(0, 4000);
        g.after_frame(800_000, 4000);
        g.before_frame(at(1, 60), 4000);
        assert_eq!(g.before_frame(at(5, 1), 4000), Some(18));
    }

    #[test]
    fn output_size_keeps_aspect_and_never_upscales() {
        assert_eq!(output_size(1920, 1080, 0), (1920, 1080));
        assert_eq!(output_size(2560, 1440, 1080), (1920, 1080));
        assert_eq!(output_size(1280, 720, 1080), (1280, 720));
        assert_eq!(output_size(1001, 701, 0), (1000, 700));
    }
}
