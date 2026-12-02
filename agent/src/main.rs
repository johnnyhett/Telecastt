//! telecastt-agent — the native host agent.
//!
//! Slice 1: enumerate monitors and capture any one of them with DXGI Desktop
//! Duplication, reporting real frame rate, latency and dirty-region stats.
//! Later slices add hardware encode, input injection, virtual displays, and
//! wiring into the WebRTC mesh.
//!
//! Usage:
//!   telecastt-agent monitors
//!   telecastt-agent capture [--monitor N] [--seconds S] [--snapshot out.png]

#[cfg(windows)]
use telecastt_agent::capture;

#[cfg(not(windows))]
fn main() {
    eprintln!("telecastt-agent currently supports Windows hosts only.");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("monitors") => cmd_monitors(),
        Some("capture") => cmd_capture(&args[1..]),
        _ => {
            eprintln!(
                "usage:\n  telecastt-agent monitors\n  telecastt-agent capture [--monitor N] [--seconds S] [--snapshot out.png]"
            );
            std::process::exit(2);
        }
    }
}

#[cfg(windows)]
fn cmd_monitors() -> anyhow::Result<()> {
    capture::init_dpi_awareness();
    for m in capture::list_monitors()? {
        println!(
            "[{}] {} {}x{} at ({},{}){} — {}",
            m.index,
            m.device_name,
            m.width,
            m.height,
            m.left,
            m.top,
            if m.primary { " primary" } else { "" },
            m.adapter_name
        );
    }
    Ok(())
}

#[cfg(windows)]
fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

#[cfg(windows)]
fn cmd_capture(args: &[String]) -> anyhow::Result<()> {
    use anyhow::Context;
    use std::time::{Duration, Instant};

    let monitor: usize = flag(args, "--monitor")
        .unwrap_or("0")
        .parse()
        .context("--monitor")?;
    let seconds: f64 = flag(args, "--seconds")
        .unwrap_or("5")
        .parse()
        .context("--seconds")?;
    let snapshot = flag(args, "--snapshot");

    let mut cap = capture::MonitorCapture::new(monitor)?;
    let m = cap.monitor.clone();
    println!(
        "capturing [{}] {} {}x{} for {seconds}s…",
        m.index, m.device_name, m.width, m.height
    );

    let start = Instant::now();
    let deadline = start + Duration::from_secs_f64(seconds);
    let (mut frames, mut skipped, mut dirty_px) = (0u64, 0u64, 0u64);
    let mut acquire_us: Vec<u64> = Vec::new();
    let full = m.width as u64 * m.height as u64;

    while Instant::now() < deadline {
        let t = Instant::now();
        if let Some(frame) = cap.acquire(16)? {
            acquire_us.push(t.elapsed().as_micros() as u64);
            frames += 1;
            skipped += frame.accumulated.saturating_sub(1) as u64;
            dirty_px += frame.dirty_area();
        }
    }
    let secs = start.elapsed().as_secs_f64();
    acquire_us.sort_unstable();
    let pct = |p: f64| {
        acquire_us
            .get(((acquire_us.len() as f64 - 1.0) * p) as usize)
            .copied()
            .unwrap_or(0)
    };

    println!(
        "frames with new content: {frames} ({:.1} fps)",
        frames as f64 / secs
    );
    println!("compositor frames coalesced: {skipped}");
    if frames > 0 {
        println!(
            "mean dirty area: {:.1}% of screen per frame",
            100.0 * dirty_px as f64 / (frames as f64 * full as f64)
        );
        println!(
            "acquire wait (µs): p50 {} p95 {} p99 {}",
            pct(0.5),
            pct(0.95),
            pct(0.99)
        );
    } else {
        println!("(screen was idle — move a window or play a video to generate frames)");
    }

    if let Some(path) = snapshot {
        // Guarantee one frame for the snapshot even on an idle desktop: the
        // first acquire after (re)opening always returns the full image.
        // Windows allows one duplication per output per process, so close the
        // benchmark session first.
        drop(cap);
        let mut cap = capture::MonitorCapture::new(monitor)?;
        let t = Instant::now();
        while cap.acquire(100)?.is_none() {
            anyhow::ensure!(
                t.elapsed() < Duration::from_secs(3),
                "no frame for snapshot"
            );
        }
        let (w, h, mut bgra) = cap.read_bgra()?;
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2); // BGRA → RGBA
            px[3] = 255;
        }
        let file = std::io::BufWriter::new(std::fs::File::create(path)?);
        let mut enc = png::Encoder::new(file, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header()?.write_image_data(&bgra)?;
        println!("snapshot written to {path} ({w}x{h})");
    }
    Ok(())
}
