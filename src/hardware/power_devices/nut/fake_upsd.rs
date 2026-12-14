//! A scripted NUT server on a loopback port, for the tests of the adapter.

use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};

/// The reply of a `LIST UPS` query of the fixtures.
pub(crate) const LIST_UPS: &str = include_str!("fixtures/list-ups.txt");
/// The variables of the UPS `rack` while it is on line power.
pub(crate) const RACK_ONLINE: &str = include_str!("fixtures/list-var-online.txt");
/// The variables of the UPS `rack` while it runs on battery.
pub(crate) const RACK_ON_BATTERY: &str = include_str!("fixtures/list-var-on-battery.txt");
/// The variables of the UPS `rack` while it charges with a low battery and garbled numbers.
pub(crate) const RACK_CHARGING_LOW: &str = include_str!("fixtures/list-var-charging-low.txt");

const SERVER_PATIENCE: Duration = Duration::from_secs(3);

/// What the scripted server does with one request line.
pub(crate) enum Answer {
    /// Writes the text as the reply.
    Text(String),
    /// Reads the request and says nothing.
    Silence,
    /// Drops the connection.
    Close,
}

/// A server that accepts a fixed number of connections and answers by a script.
pub(crate) struct FakeUpsd {
    pub(crate) port: u16,
    requests: Arc<Mutex<Vec<String>>>,
    worker: JoinHandle<()>,
}

impl FakeUpsd {
    /// Starts the server. It serves `connections` connections and then stops.
    pub(crate) fn spawn(
        connections: usize,
        responder: impl Fn(&str) -> Answer + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&requests);
        let worker = thread::spawn(move || {
            for stream in listener.incoming().take(connections).flatten() {
                serve(stream, &responder, &log);
            }
        });
        Self {
            port,
            requests,
            worker,
        }
    }

    /// Waits for the server to finish and returns every request line it received.
    pub(crate) fn requests(self) -> Vec<String> {
        self.worker.join().unwrap();
        self.requests.lock().unwrap().clone()
    }
}

/// A responder that answers the two list queries from the fixtures.
pub(crate) fn rack_server(variables: &'static str) -> impl Fn(&str) -> Answer + Send + 'static {
    move |request| match request {
        "LIST UPS" => Answer::Text(LIST_UPS.to_owned()),
        "LIST VAR rack" => Answer::Text(variables.to_owned()),
        "LIST VAR desk" => Answer::Text("ERR DATA-STALE\n".to_owned()),
        "LOGOUT" => Answer::Close,
        _ => Answer::Text("ERR UNKNOWN-COMMAND\n".to_owned()),
    }
}

fn serve(
    stream: std::net::TcpStream,
    responder: &impl Fn(&str) -> Answer,
    log: &Mutex<Vec<String>>,
) {
    stream.set_read_timeout(Some(SERVER_PATIENCE)).unwrap();
    let mut writer = stream.try_clone().unwrap();
    for line in BufReader::new(stream).lines().map_while(Result::ok) {
        log.lock().unwrap().push(line.clone());
        match responder(&line) {
            Answer::Text(text) => {
                if writer.write_all(text.as_bytes()).is_err() {
                    return;
                }
            }
            Answer::Silence => {}
            Answer::Close => return,
        }
    }
}
