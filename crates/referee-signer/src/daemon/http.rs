//! Serve one request per socket. tiny_http::Server strips Connection: close
//! and drains unread bodies on drop, so it cannot promptly release a handler
//! when a client stops sending a rejected request.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use tiny_http::{Header, StatusCode};

const MAX_HANDLERS: usize = 16;
const MAX_HEADERS: u64 = 16 * 1024;
const MAX_BODY: usize = 16 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(10);

fn set_remaining_timeout(socket: &TcpStream, deadline: Instant) -> io::Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    socket.set_read_timeout(Some(remaining))?;
    socket.set_write_timeout(Some(remaining))
}

// A single read_line, read_exact or write_all can issue many socket calls.
// Refresh the remaining budget beneath the buffer and the chunk decoder.
#[derive(Clone, Copy)]
struct DeadlineSocket<'a> {
    socket: &'a TcpStream,
    deadline: Instant,
}

impl Read for DeadlineSocket<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        set_remaining_timeout(self.socket, self.deadline)?;
        let n = self.socket.read(buf)?;
        if Instant::now() >= self.deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(n)
    }
}

impl Write for DeadlineSocket<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        set_remaining_timeout(self.socket, self.deadline)?;
        self.socket.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

pub(super) struct Request<'a> {
    pub method: String,
    pub path: String,
    pub headers: Vec<Header>,
    reader: BufReader<DeadlineSocket<'a>>,
}

impl<'a> Request<'a> {
    fn parse(stream: DeadlineSocket<'a>) -> Result<Self> {
        let header_deadline = stream.deadline.min(Instant::now() + HEADER_TIMEOUT);
        let header_stream = DeadlineSocket {
            socket: stream.socket,
            deadline: header_deadline,
        };
        let mut reader = BufReader::new(header_stream);
        let mut head = (&mut reader).take(MAX_HEADERS);
        let mut line = String::new();
        set_remaining_timeout(stream.socket, header_deadline)?;
        head.read_line(&mut line)?;
        let mut parts = line
            .strip_suffix("\r\n")
            .context("bad request line")?
            .split(' ');
        let method = parts.next().context("missing method")?.to_owned();
        let path = parts.next().context("missing path")?.to_owned();
        ensure!(
            matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1")) && parts.next().is_none(),
            "bad request line"
        );
        let mut headers = Vec::new();
        loop {
            line.clear();
            set_remaining_timeout(stream.socket, header_deadline)?;
            head.read_line(&mut line)?;
            let line = line
                .strip_suffix("\r\n")
                .context("bad or oversized headers")?;
            if line.is_empty() {
                break;
            }
            ensure!(line.is_ascii() && !line.contains('\r'), "invalid header");
            headers.push(
                line.parse::<Header>()
                    .map_err(|_| anyhow::anyhow!("invalid header"))?,
            );
        }
        // Headers finished within the tight unauthenticated budget; restore the full request deadline for body reads.
        reader.get_mut().deadline = stream.deadline;
        Ok(Self {
            method,
            path,
            headers,
            reader,
        })
    }

    fn unique_header(&self, name: &'static str) -> Result<Option<&str>> {
        let mut values = self.headers.iter().filter(|h| h.field.equiv(name));
        let value = values.next().map(|h| h.value.as_str());
        ensure!(values.next().is_none(), "duplicate header");
        Ok(value)
    }

    /// None means the declared or decoded body exceeds the limit.
    pub fn read_body(&mut self) -> Result<Option<Vec<u8>>> {
        let stream = self.reader.get_ref();
        set_remaining_timeout(stream.socket, stream.deadline)?;
        let length = match (
            self.unique_header("Content-Length")?,
            self.unique_header("Transfer-Encoding")?,
        ) {
            (Some(value), None) if value.bytes().all(|b| b.is_ascii_digit()) => {
                let n = value.parse::<usize>()?;
                if n > MAX_BODY {
                    return Ok(None);
                }
                Some(n)
            }
            (None, Some(value)) if value.eq_ignore_ascii_case("chunked") => None,
            _ => anyhow::bail!("invalid body framing"),
        };
        if let Some(expect) = self.unique_header("Expect")? {
            ensure!(
                expect.eq_ignore_ascii_case("100-continue"),
                "invalid expectation"
            );
            self.reader
                .get_mut()
                .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        }
        if let Some(n) = length {
            let mut body = vec![0; n];
            self.reader.read_exact(&mut body)?;
            Ok(Some(body))
        } else {
            let mut body = Vec::new();
            let raw = (&mut self.reader).take((MAX_BODY * 2) as u64);
            chunked_transfer::Decoder::new(raw)
                .take(MAX_BODY as u64 + 1)
                .read_to_end(&mut body)?;
            Ok((body.len() <= MAX_BODY).then_some(body))
        }
    }
}

fn respond(mut stream: DeadlineSocket<'_>, code: u16, body: Value) {
    let reason = StatusCode(code).default_reason_phrase();
    let body = body.to_string();
    let response = format!(
        "HTTP/1.1 {code} {reason}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.socket.shutdown(Shutdown::Write);
}

pub(super) fn handle(
    socket: TcpStream,
    deadline: Instant,
    handler: impl FnOnce(&mut Request<'_>) -> Result<(u16, Value)>,
) {
    let stream = DeadlineSocket {
        socket: &socket,
        deadline,
    };
    match Request::parse(stream).and_then(|mut request| handler(&mut request)) {
        Ok((code, body)) => respond(
            DeadlineSocket {
                socket: &socket,
                deadline: Instant::now() + IO_TIMEOUT,
            },
            code,
            body,
        ),
        Err(err) => {
            if err.chain().any(|cause| {
                cause
                    .downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::TimedOut)
            }) {
                let _ = socket.shutdown(Shutdown::Both);
            } else {
                respond(stream, 400, json!({"error":"request refused"}));
            }
        }
    }
}

pub(super) fn serve(
    bind: &str,
    on_listening: impl FnOnce(SocketAddr),
    handler: impl Fn(&mut Request<'_>) -> Result<(u16, Value)> + Send + Sync + 'static,
) -> Result<()> {
    let listener = TcpListener::bind(bind).context("cannot bind")?;
    let local_addr = listener.local_addr()?;
    let handler = Arc::new(handler);
    let mut workers = Vec::<thread::JoinHandle<()>>::new();
    // A close with unread input can reset the connection on Windows before
    // the peer sees the 503. Keep the last half-closed socket until the next
    // accept, without blocking the listener or accumulating rejected sockets.
    let mut closing = None;
    let _ = writeln!(io::stderr(), "listening on {local_addr}");
    on_listening(local_addr);
    for socket in listener.incoming() {
        let socket = match socket {
            Ok(socket) => socket,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        drop(closing.take());
        workers.retain(|worker| !worker.is_finished());
        if workers.len() == MAX_HANDLERS {
            let stream = DeadlineSocket {
                socket: &socket,
                deadline: Instant::now() + IO_TIMEOUT,
            };
            respond(stream, 503, json!({"error":"busy"}));
            closing = Some(socket);
            continue;
        }
        let handler = handler.clone();
        workers.push(thread::Builder::new().spawn(move || {
            let deadline = Instant::now() + IO_TIMEOUT;
            handle(socket, deadline, handler.as_ref());
        })?);
    }
    anyhow::bail!("signer listener stopped")
}
