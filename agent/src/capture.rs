//! Monitor capture via DXGI Desktop Duplication.
//!
//! Desktop Duplication hands us each monitor's composed frame as a GPU texture,
//! plus the dirty and moved rectangles since the previous frame. Frames stay on
//! the GPU (`CapturedFrame::texture`) so the encoder can consume them without a
//! CPU round-trip; `read_bgra` copies to system memory only when asked
//! (snapshots, tests).

use anyhow::{Context, Result, bail};
use std::time::Instant;
use windows::Win32::Foundation::{HMODULE, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_MODE_ROTATION;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_MOVE_RECT, DXGI_OUTPUT_DESC, IDXGIAdapter1,
    IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::core::Interface;

/// One physical or virtual monitor attached to a GPU.
#[derive(Debug, Clone)]
pub struct MonitorInfo {
    /// Stable index across `list_monitors()` calls while topology is unchanged.
    pub index: usize,
    pub adapter_index: u32,
    pub output_index: u32,
    pub adapter_name: String,
    pub device_name: String,
    /// Position on the virtual desktop, in physical pixels.
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub rotation: i32,
    pub primary: bool,
}

/// Desktop Duplication requires a per-monitor DPI-aware process, otherwise
/// coordinates are virtualized and duplication can fail. Idempotent.
pub fn init_dpi_awareness() {
    // SAFETY: plain Win32 call; failure (already set) is harmless.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

fn wide_to_string(w: &[u16]) -> String {
    let end = w.iter().position(|&c| c == 0).unwrap_or(w.len());
    String::from_utf16_lossy(&w[..end])
}

fn outputs() -> Result<Vec<(IDXGIAdapter1, IDXGIOutput1, MonitorInfo)>> {
    // SAFETY: COM calls on interfaces we own; all out-params are initialized.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().context("CreateDXGIFactory1")?;
        let mut found = Vec::new();
        let mut a = 0u32;
        loop {
            let adapter = match factory.EnumAdapters1(a) {
                Ok(adapter) => adapter,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(e).context("EnumAdapters1"),
            };
            let adesc = adapter.GetDesc1().context("GetDesc1")?;
            let mut o = 0u32;
            loop {
                let output = match adapter.EnumOutputs(o) {
                    Ok(output) => output,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(e) => return Err(e).context("EnumOutputs"),
                };
                let desc: DXGI_OUTPUT_DESC = output.GetDesc().context("GetDesc")?;
                if desc.AttachedToDesktop.as_bool() {
                    let r: RECT = desc.DesktopCoordinates;
                    let info = MonitorInfo {
                        index: found.len(),
                        adapter_index: a,
                        output_index: o,
                        adapter_name: wide_to_string(&adesc.Description),
                        device_name: wide_to_string(&desc.DeviceName),
                        left: r.left,
                        top: r.top,
                        width: (r.right - r.left) as u32,
                        height: (r.bottom - r.top) as u32,
                        rotation: desc.Rotation.0,
                        primary: r.left == 0 && r.top == 0,
                    };
                    found.push((adapter.clone(), output.cast::<IDXGIOutput1>()?, info));
                }
                o += 1;
            }
            a += 1;
        }
        Ok(found)
    }
}

/// Every monitor currently attached to the desktop.
pub fn list_monitors() -> Result<Vec<MonitorInfo>> {
    Ok(outputs()?.into_iter().map(|(_, _, info)| info).collect())
}

/// A captured frame. The texture is only valid until the next `acquire` call.
pub struct CapturedFrame<'a> {
    pub texture: &'a ID3D11Texture2D,
    /// Regions whose pixels changed since the previous frame (empty on the first).
    pub dirty_rects: &'a [RECT],
    /// Regions the compositor moved (scrolling, window drags).
    pub move_rects: &'a [DXGI_OUTDUPL_MOVE_RECT],
    /// Frames the OS composed since our last acquire (>1 means we fell behind).
    pub accumulated: u32,
    pub acquired_at: Instant,
}

impl CapturedFrame<'_> {
    /// Total changed area in pixels, for adaptive-quality decisions.
    pub fn dirty_area(&self) -> u64 {
        self.dirty_rects
            .iter()
            .map(|r| ((r.right - r.left).max(0) as u64) * ((r.bottom - r.top).max(0) as u64))
            .sum()
    }
}

/// Duplicates one monitor. Recovers transparently from `ACCESS_LOST`
/// (mode changes, UAC secure desktop, fullscreen exclusive apps).
pub struct MonitorCapture {
    pub monitor: MonitorInfo,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    output: IDXGIOutput1,
    dupl: Option<IDXGIOutputDuplication>,
    holding_frame: bool,
    current: Option<ID3D11Texture2D>,
    dirty: Vec<RECT>,
    moves: Vec<DXGI_OUTDUPL_MOVE_RECT>,
    staging: Option<ID3D11Texture2D>,
}

impl MonitorCapture {
    pub fn new(index: usize) -> Result<Self> {
        init_dpi_awareness();
        let (adapter, output, monitor) = outputs()?
            .into_iter()
            .nth(index)
            .with_context(|| format!("no monitor with index {index}"))?;
        if monitor.rotation != DXGI_MODE_ROTATION(1).0 && monitor.rotation != 0 {
            eprintln!(
                "[capture] monitor is rotated; frames are delivered unrotated (not yet handled)"
            );
        }

        let mut device = None;
        let mut context = None;
        // SAFETY: out-params are valid Option slots; adapter outlives the call.
        unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .context("D3D11CreateDevice")?;
        }
        let mut cap = Self {
            monitor,
            device: device.context("no D3D11 device")?,
            context: context.context("no D3D11 context")?,
            output,
            dupl: None,
            holding_frame: false,
            current: None,
            dirty: Vec::new(),
            moves: Vec::new(),
            staging: None,
        };
        cap.reopen()?;
        Ok(cap)
    }

    pub fn device(&self) -> &ID3D11Device {
        &self.device
    }

    fn reopen(&mut self) -> Result<()> {
        self.dupl = None;
        self.holding_frame = false;
        // SAFETY: device and output are live COM objects owned by self.
        let dupl = unsafe { self.output.DuplicateOutput(&self.device) }.context(
            "DuplicateOutput (another app may already be duplicating, or no desktop session)",
        )?;
        self.dupl = Some(dupl);
        Ok(())
    }

    fn release_held(&mut self) {
        if self.holding_frame {
            if let Some(d) = &self.dupl {
                // SAFETY: we hold exactly one acquired frame.
                unsafe {
                    let _ = d.ReleaseFrame();
                }
            }
            self.holding_frame = false;
        }
    }

    /// Wait up to `timeout_ms` for the next frame with new content.
    /// Returns `Ok(None)` on timeout (screen unchanged).
    pub fn acquire(&mut self, timeout_ms: u32) -> Result<Option<CapturedFrame<'_>>> {
        self.release_held();
        if self.dupl.is_none() {
            self.reopen()?;
        }
        let dupl = self.dupl.clone().expect("duplication open");

        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        // SAFETY: out-params are valid; on success we must ReleaseFrame later.
        let acquired = unsafe { dupl.AcquireNextFrame(timeout_ms, &mut info, &mut resource) };
        match acquired {
            Ok(()) => {}
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                self.dupl = None;
                return Ok(None);
            }
            Err(e) => return Err(e).context("AcquireNextFrame"),
        }
        self.holding_frame = true;

        // Pointer-only updates carry no new image.
        if info.LastPresentTime == 0 {
            return Ok(None);
        }

        let texture: ID3D11Texture2D = resource.context("frame without resource")?.cast()?;
        self.read_metadata(&dupl, info.TotalMetadataBufferSize)?;
        self.current = Some(texture);
        Ok(Some(CapturedFrame {
            texture: self.current.as_ref().expect("just set"),
            dirty_rects: &self.dirty,
            move_rects: &self.moves,
            accumulated: info.AccumulatedFrames,
            acquired_at: Instant::now(),
        }))
    }

    fn read_metadata(&mut self, dupl: &IDXGIOutputDuplication, total: u32) -> Result<()> {
        self.dirty.clear();
        self.moves.clear();
        if total == 0 {
            return Ok(());
        }
        let cap = total as usize;
        // SAFETY: buffers are sized in bytes to `total`; the API reports the
        // bytes it wrote, which we convert back to element counts.
        unsafe {
            self.moves.resize(
                cap / size_of::<DXGI_OUTDUPL_MOVE_RECT>() + 1,
                Default::default(),
            );
            let mut used = 0u32;
            dupl.GetFrameMoveRects(
                (self.moves.len() * size_of::<DXGI_OUTDUPL_MOVE_RECT>()) as u32,
                self.moves.as_mut_ptr(),
                &mut used,
            )
            .context("GetFrameMoveRects")?;
            self.moves
                .truncate(used as usize / size_of::<DXGI_OUTDUPL_MOVE_RECT>());

            self.dirty
                .resize(cap / size_of::<RECT>() + 1, RECT::default());
            let mut used = 0u32;
            dupl.GetFrameDirtyRects(
                (self.dirty.len() * size_of::<RECT>()) as u32,
                self.dirty.as_mut_ptr(),
                &mut used,
            )
            .context("GetFrameDirtyRects")?;
            self.dirty.truncate(used as usize / size_of::<RECT>());
        }
        Ok(())
    }

    /// Copy the most recently acquired frame to system memory as tightly
    /// packed BGRA rows. Slow path: snapshots and tests only.
    pub fn read_bgra(&mut self) -> Result<(u32, u32, Vec<u8>)> {
        let Some(src) = self.current.clone() else {
            bail!("no frame acquired yet");
        };
        // SAFETY: standard D3D11 staging-copy-map sequence on live objects.
        unsafe {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            src.GetDesc(&mut desc);
            let needs_new = match &self.staging {
                Some(s) => {
                    let mut sd = D3D11_TEXTURE2D_DESC::default();
                    s.GetDesc(&mut sd);
                    sd.Width != desc.Width || sd.Height != desc.Height || sd.Format != desc.Format
                }
                None => true,
            };
            if needs_new {
                let mut sd = desc;
                sd.Usage = D3D11_USAGE_STAGING;
                sd.BindFlags = 0;
                sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                sd.MiscFlags = 0;
                sd.MipLevels = 1;
                sd.ArraySize = 1;
                let mut tex = None;
                self.device
                    .CreateTexture2D(&sd, None, Some(&mut tex))
                    .context("CreateTexture2D(staging)")?;
                self.staging = tex;
            }
            let staging = self.staging.clone().expect("staging created");
            self.context.CopyResource(&staging, &src);

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .context("Map(staging)")?;
            let (w, h) = (desc.Width, desc.Height);
            let row = w as usize * 4;
            let mut out = vec![0u8; row * h as usize];
            let base = mapped.pData as *const u8;
            for y in 0..h as usize {
                let src_row =
                    std::slice::from_raw_parts(base.add(y * mapped.RowPitch as usize), row);
                out[y * row..(y + 1) * row].copy_from_slice(src_row);
            }
            self.context.Unmap(&staging, 0);
            Ok((w, h, out))
        }
    }
}

impl Drop for MonitorCapture {
    fn drop(&mut self) {
        self.release_held();
    }
}
