//! A [`LogSource`] over child processes that follow a log, such as `docker logs --follow`.
//!
//! Every process gets two reader threads, one per pipe, that parse lines and push them into a
//! bounded queue. A full queue drops the newest line and counts it, so a flood can neither grow
//! the memory of the agent nor block the child. Dropping the source kills the processes.

use super::{
    super::wire::LogChannel,
    record::split_timestamp,
    source::{LogSource, Pulled, RawLine, Skipped, SourceState},
};
use std::{
    io::{self, BufRead, BufReader, Read},
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{Receiver, SyncSender, TryRecvError, sync_channel},
    },
    thread,
};
use time::OffsetDateTime;

/// The most lines a process may have queued before new ones are dropped.
pub(super) const QUEUE_LINES: usize = 2_000;
/// The longest line in bytes, the rest of a longer line is discarded.
pub(super) const MAX_LINE_BYTES: usize = 32_768;

/// One process and the queue its lines arrive in.
struct Member {
    name: String,
    child: Child,
    received: Receiver<RawLine>,
    skipped: Arc<AtomicU64>,
    closed: bool,
}

impl Member {
    fn spawn(program: &str, arguments: &[String], name: &str) -> io::Result<Self> {
        let mut command = Command::new(program);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let (sender, received) = sync_channel(QUEUE_LINES);
        let skipped = Arc::new(AtomicU64::new(0));
        if let Some(pipe) = child.stdout.take() {
            read_in_background(pipe, LogChannel::Stdout, name, &sender, &skipped);
        }
        if let Some(pipe) = child.stderr.take() {
            read_in_background(pipe, LogChannel::Stderr, name, &sender, &skipped);
        }
        Ok(Self {
            name: name.to_owned(),
            child,
            received,
            skipped,
            closed: false,
        })
    }

    fn drain(&mut self, room: usize, lines: &mut Vec<RawLine>) {
        let mut taken = 0;
        while taken < room {
            match self.received.try_recv() {
                Ok(line) => {
                    lines.push(line);
                    taken += 1;
                }
                Err(TryRecvError::Empty) => return,
                Err(TryRecvError::Disconnected) => {
                    self.closed = true;
                    return;
                }
            }
        }
    }

    fn ended(&mut self) -> Option<bool> {
        if !self.closed {
            return None;
        }
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.success()),
            Ok(None) => None,
            Err(_) => Some(false),
        }
    }
}

impl Drop for Member {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_in_background(
    pipe: impl Read + Send + 'static,
    channel: LogChannel,
    name: &str,
    sender: &SyncSender<RawLine>,
    skipped: &Arc<AtomicU64>,
) {
    let sender = sender.clone();
    let skipped = Arc::clone(skipped);
    let name = name.to_owned();
    let _ = thread::Builder::new()
        .name(String::from("nodestats-log-reader"))
        .spawn(move || read_lines(pipe, channel, &name, &sender, &skipped));
}

fn read_lines(
    pipe: impl Read,
    channel: LogChannel,
    name: &str,
    sender: &SyncSender<RawLine>,
    skipped: &AtomicU64,
) {
    let mut reader = BufReader::new(pipe);
    let mut buffer = Vec::new();
    while let Ok(true) = read_line(&mut reader, &mut buffer) {
        let text = String::from_utf8_lossy(&buffer);
        let (timestamp, text) = split_timestamp(&text, OffsetDateTime::now_utc());
        let line = RawLine {
            source: name.to_owned(),
            channel,
            timestamp,
            text: text.to_owned(),
        };
        match sender.try_send(line) {
            Ok(()) => {}
            Err(std::sync::mpsc::TrySendError::Full(_)) => {
                skipped.fetch_add(1, Ordering::Relaxed);
            }
            Err(std::sync::mpsc::TrySendError::Disconnected(_)) => return,
        }
    }
}

/// Reads one line into `buffer` without its newline, keeping at most [`MAX_LINE_BYTES`] bytes of
/// it. Returns `false` at the end of the stream.
fn read_line(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> io::Result<bool> {
    buffer.clear();
    let mut read_any = false;
    loop {
        let available = match reader.fill_buf() {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if available.is_empty() {
            return Ok(read_any);
        }
        read_any = true;
        let newline = available.iter().position(|byte| *byte == b'\n');
        let end = newline.unwrap_or(available.len());
        let room = MAX_LINE_BYTES.saturating_sub(buffer.len());
        buffer.extend_from_slice(&available[..end.min(room)]);
        let consumed = newline.map_or(available.len(), |index| index + 1);
        reader.consume(consumed);
        if newline.is_some() {
            if buffer.last() == Some(&b'\r') {
                buffer.pop();
            }
            return Ok(true);
        }
    }
}

/// Follows the output of one or more processes as a single [`LogSource`].
pub(super) struct ProcessSource {
    members: Vec<Member>,
}

/// One process to follow: the program, its arguments and the source name of its lines.
pub(super) struct Follow {
    pub(super) program: String,
    pub(super) arguments: Vec<String>,
    pub(super) name: String,
}

impl ProcessSource {
    /// Starts every process of `follows`. When one cannot start, the ones already running are
    /// stopped again and the error is returned.
    pub(super) fn spawn(follows: &[Follow]) -> io::Result<Self> {
        let mut members = Vec::with_capacity(follows.len());
        for follow in follows {
            members.push(Member::spawn(
                &follow.program,
                &follow.arguments,
                &follow.name,
            )?);
        }
        Ok(Self { members })
    }
}

impl LogSource for ProcessSource {
    fn pull(&mut self, limit: usize) -> Pulled {
        let mut lines = Vec::new();
        let mut skipped = Vec::new();
        for member in &mut self.members {
            let room = limit.saturating_sub(lines.len());
            member.drain(room, &mut lines);
            let lost = member.skipped.swap(0, Ordering::Relaxed);
            if lost > 0 {
                skipped.push(Skipped {
                    source: member.name.clone(),
                    count: lost,
                });
            }
        }
        lines.sort_by_key(|line| line.timestamp);
        let outcomes: Vec<Option<bool>> = self.members.iter_mut().map(Member::ended).collect();
        let state = if outcomes.iter().any(Option::is_none) {
            SourceState::Running
        } else if outcomes.iter().all(|success| *success == Some(true)) {
            SourceState::Finished
        } else {
            SourceState::Failed(String::from("The log command ended with an error"))
        };
        Pulled {
            lines,
            skipped,
            state,
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn shell(script: &str, name: &str) -> Follow {
        Follow {
            program: String::from("sh"),
            arguments: vec![String::from("-c"), script.to_owned()],
            name: name.to_owned(),
        }
    }

    fn read_to_end(source: &mut ProcessSource) -> (Vec<RawLine>, u64, SourceState) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut lines = Vec::new();
        let mut lost = 0;
        loop {
            let pulled = source.pull(10_000);
            lines.extend(pulled.lines);
            lost += pulled
                .skipped
                .iter()
                .map(|skipped| skipped.count)
                .sum::<u64>();
            if pulled.state != SourceState::Running {
                return (lines, lost, pulled.state);
            }
            assert!(Instant::now() < deadline, "the process never ended");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn lines_keep_their_timestamp_pipe_and_source_and_the_end_is_reported() {
        let mut source = ProcessSource::spawn(&[shell(
            "echo '2026-01-01T00:00:01.5Z out one'; echo 'err one' >&2; echo plain",
            "web",
        )])
        .unwrap();
        let (lines, lost, state) = read_to_end(&mut source);
        assert_eq!(state, SourceState::Finished);
        assert_eq!(lost, 0);
        assert_eq!(lines.len(), 3);
        let stamped = lines.iter().find(|line| line.text == "out one").unwrap();
        assert_eq!(stamped.timestamp.unix_timestamp(), 1_767_225_601);
        assert_eq!(stamped.channel, LogChannel::Stdout);
        assert_eq!(stamped.source, "web");
        let failed = lines.iter().find(|line| line.text == "err one").unwrap();
        assert_eq!(failed.channel, LogChannel::Stderr);
        assert!(lines.iter().any(|line| line.text == "plain"));
    }

    #[test]
    fn a_failing_process_is_reported_as_a_failed_source() {
        let mut source = ProcessSource::spawn(&[shell("echo before; exit 3", "web")]).unwrap();
        let (lines, _, state) = read_to_end(&mut source);
        assert_eq!(lines.len(), 1);
        assert!(matches!(state, SourceState::Failed(_)), "{state:?}");
    }

    #[test]
    fn a_program_that_does_not_exist_cannot_be_followed() {
        let missing = Follow {
            program: String::from("/nonexistent/nodestats-test-program"),
            arguments: Vec::new(),
            name: String::from("web"),
        };
        assert!(ProcessSource::spawn(&[missing]).is_err());
    }

    #[test]
    fn a_flood_fills_the_bounded_queue_and_the_rest_is_counted() {
        let mut source = ProcessSource::spawn(&[shell(
            "i=0; while [ $i -lt 6000 ]; do echo line$i; i=$((i+1)); done",
            "web",
        )])
        .unwrap();
        thread::sleep(Duration::from_millis(1_500));
        let (lines, lost, state) = read_to_end(&mut source);
        assert_eq!(state, SourceState::Finished);
        assert!(lines.len() <= QUEUE_LINES + 100, "{} lines", lines.len());
        assert_eq!(lines.len() as u64 + lost, 6000);
        assert!(lost > 0);
    }

    #[test]
    fn an_endless_line_is_cut_instead_of_filling_the_memory() {
        let mut source = ProcessSource::spawn(&[shell(
            "head -c 200000 /dev/zero | tr '\\0' x; echo; echo next",
            "web",
        )])
        .unwrap();
        let (lines, _, _) = read_to_end(&mut source);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text.len(), MAX_LINE_BYTES);
        assert_eq!(lines[1].text, "next");
    }

    #[test]
    fn several_processes_merge_in_timestamp_order_and_end_together() {
        let mut source = ProcessSource::spawn(&[
            shell(
                "echo '2026-01-01T00:00:03Z c'; echo '2026-01-01T00:00:01Z a'",
                "one",
            ),
            shell("echo '2026-01-01T00:00:02Z b'", "two"),
        ])
        .unwrap();
        thread::sleep(Duration::from_millis(600));
        let pulled = source.pull(100);
        let texts: Vec<&str> = pulled.lines.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(texts, ["a", "b", "c"]);
        let (rest, _, state) = read_to_end(&mut source);
        assert!(rest.is_empty());
        assert_eq!(state, SourceState::Finished);
    }

    #[test]
    fn dropping_the_source_stops_the_process() {
        let mut source = ProcessSource::spawn(&[shell("echo $$; exec sleep 60", "web")]).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let pid = loop {
            let pulled = source.pull(10);
            if let Some(line) = pulled.lines.first() {
                break line.text.clone();
            }
            assert!(
                Instant::now() < deadline,
                "the process never printed its id"
            );
            thread::sleep(Duration::from_millis(10));
        };
        let alive = || {
            std::process::Command::new("kill")
                .args(["-0", &pid])
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        assert!(alive());
        drop(source);
        assert!(!alive());
    }

    #[test]
    fn lines_are_read_whole_with_windows_endings_and_a_last_line_without_newline() {
        let mut reader = std::io::Cursor::new(b"one\r\ntwo\nthree".to_vec());
        let mut buffer = Vec::new();
        let mut seen = Vec::new();
        while read_line(&mut reader, &mut buffer).unwrap() {
            seen.push(String::from_utf8(buffer.clone()).unwrap());
        }
        assert_eq!(seen, ["one", "two", "three"]);
    }
}
