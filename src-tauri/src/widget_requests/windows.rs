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
}
