//! Runs a `!command` config value the way Node's `execSync` does on Unix.
use crate::request_history::blank;
use std::{
    io::Read,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_OUTPUT: u64 = 1024 * 1024;

/// Trimmed standard output, or `None` when the command fails, times out, prints more than
/// 1 MiB or prints nothing. Blocks for up to ten seconds.
pub(crate) fn run(command: &str) -> Option<String> {
    let mut child = Command::new("/bin/sh")
        .args(["-c", command])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let output = finish(&mut child, Instant::now() + TIMEOUT);
    if output.is_none() {
        // Already exited is fine; either way the child must be reaped.
        let _ = child.kill();
        let _ = child.wait();
    }
    let output = String::from_utf8_lossy(&output?)
        .trim_matches(blank)
        .to_owned();
    (!output.is_empty()).then_some(output)
}

/// Waits for both end of output and exit: a background process can hold the pipe open after
/// the shell exits, and the shell can close its output before it exits.
fn finish(child: &mut Child, deadline: Instant) -> Option<Vec<u8>> {
    let stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut bytes);
        // The receiver is gone once the command has timed out.
        let _ = sender.send(read.map(|_| bytes));
    });
    let bytes = receiver
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()?
        .ok()?;
    if bytes.len() as u64 > MAX_OUTPUT {
        return None;
    }
    loop {
        if let Some(status) = child.try_wait().ok()? {
            return status.success().then_some(bytes);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(5));
    }
}
