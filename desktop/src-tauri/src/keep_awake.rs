//! Keeps the computer from sleeping while the setting is on (`AppSettings::keep_awake`). The display
//! may still turn off. Windows holds a thread execution state, so `set` must always be called from
//! the same long-lived thread; macOS and Linux hold a helper process that exits with Lectra.

#[derive(Default)]
pub struct KeepAwake {
    wanted: bool,
    #[cfg(not(windows))]
    helper: Option<std::process::Child>,
}

impl KeepAwake {
    /// Apply the setting. A failure is returned once, when it happens.
    pub fn set(&mut self, on: bool) -> Result<(), String> {
        if on == self.wanted {
            return self.check();
        }
        self.wanted = on;
        self.apply(on)
    }

    #[cfg(windows)]
    fn apply(&mut self, on: bool) -> Result<(), String> {
        use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        let flags = if on { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS };
        // SAFETY: takes a plain flag set and affects only the calling thread's execution state.
        if unsafe { SetThreadExecutionState(flags) } == 0 {
            return Err("SetThreadExecutionState failed".into());
        }
        Ok(())
    }

    #[cfg(windows)]
    fn check(&mut self) -> Result<(), String> {
        Ok(())
    }

    #[cfg(not(windows))]
    fn apply(&mut self, on: bool) -> Result<(), String> {
        if let Some(mut child) = self.helper.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if !on {
            return Ok(());
        }
        let pid = std::process::id().to_string();
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut c = std::process::Command::new("/usr/bin/caffeinate");
            c.args(["-i", "-w", &pid]);
            c
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = {
            let mut c = std::process::Command::new(crate::model_manager::system_tool("systemd-inhibit"));
            c.args(["--what=sleep:idle", "--who=Lectra", "--why=Lectra is running", "--mode=block"]);
            c.args(["tail", &format!("--pid={pid}"), "-f", "/dev/null"]);
            c
        };
        let child = command.stdin(std::process::Stdio::null()).spawn().map_err(|e| e.to_string())?;
        self.helper = Some(child);
        Ok(())
    }

    #[cfg(not(windows))]
    fn check(&mut self) -> Result<(), String> {
        let exited = match self.helper.as_mut() {
            Some(child) => child.try_wait().map_err(|e| e.to_string())?,
            None => None,
        };
        match exited {
            Some(status) => {
                self.helper = None;
                Err(status.to_string())
            }
            None => Ok(()),
        }
    }
}
