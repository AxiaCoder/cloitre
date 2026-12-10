use std::os::windows::process::CommandExt;
use std::process::Command;

use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// Makes `command` start without a console window, so none flashes on screen.
pub fn hide_console(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hiding_the_console_keeps_the_program() {
        let mut command = Command::new("tool");
        hide_console(&mut command);
        assert_eq!(command.get_program(), "tool");
    }

    #[test]
    fn a_widget_command_starts_without_a_console_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = std::env::var_os("PATH");
        let powershell = crate::launch::find_on_path("powershell", path.as_deref()).unwrap();
        let script = "$k = Add-Type -Name K -Namespace C -PassThru -MemberDefinition \
                      '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow(); \
                      [DllImport(\"kernel32.dll\")] public static extern uint GetConsoleProcessList(uint[] l, uint n);'; \
                      [Console]::Out.Write(\"$($k::GetConsoleWindow()) $($k::GetConsoleProcessList((New-Object uint32[] 16), 16))\")";
        let args = ["-NoProfile", "-NonInteractive", "-Command", script].map(str::to_owned);
        let output = crate::widget_requests::run(
            crate::widget_requests::command_for(&powershell, &args, dir.path()),
            std::time::Duration::from_secs(60),
            1024,
        )
        .unwrap();
        assert_eq!(output.stdout.trim(), "0 1", "{}", output.stderr);
    }
}
