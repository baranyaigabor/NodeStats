//! Tests of the ESXi collector against invented responses. No value here comes from a real host.

use super::{
    CONFIG_FILE, Config, Connection, MAX_BACKOFF, POLL_INTERVAL, READING_MAX_AGE, Source, backoff,
    confirm_fingerprint, display_name, identity_metadata,
    readings::{Datastore, Host, Machine, collect, host_metrics, machine_metrics},
    service_unit, setup_lock, trusted, untrusted,
    vsphere::{
        Failure, Fingerprint, Reference, Request, Samples, Session, Target, presented_fingerprint,
    },
};
use crate::{metrics::Metric, workloads::vm_id};
use std::{
    collections::HashSet,
    io::{Read, Write},
    net::TcpListener,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const PASSWORD: &str = "pa<ss>&\"word";
const COOKIE: &str = "vmware_soap_session=\"secret-session\"";

type Answer = dyn Fn(&str, &str) -> (u16, String) + Send + Sync;

/// A TLS server that answers SOAP calls and records the methods it was asked for.
struct FakeHost {
    address: String,
    fingerprint: Fingerprint,
    calls: Arc<Mutex<Vec<String>>>,
}

impl FakeHost {
    fn start(answer: impl Fn(&str, &str) -> (u16, String) + Send + Sync + 'static) -> Self {
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let key = rustls::pki_types::PrivatePkcs8KeyDer::from(certified.key_pair.serialize_der());
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certified.cert.der().clone()], key.into())
        .unwrap();
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&calls);
        let answer: Arc<Answer> = Arc::new(answer);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let config = Arc::clone(&config);
                let recorded = Arc::clone(&recorded);
                let answer = Arc::clone(&answer);
                thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let session = rustls::ServerConnection::new(config).unwrap();
                    let mut tls = rustls::StreamOwned::new(session, stream);
                    let Some((head, body)) = read_request(&mut tls) else {
                        return;
                    };
                    let method = body
                        .split("<e:Body><")
                        .nth(1)
                        .and_then(|rest| rest.split('>').next())
                        .unwrap_or_default()
                        .to_owned();
                    recorded.lock().unwrap().push(method.clone());
                    if !matches!(method.as_str(), "RetrieveServiceContent" | "Login") {
                        assert!(
                            head.contains(COOKIE),
                            "{method} was sent without the session"
                        );
                    }
                    let (status, body) = answer(&method, &body);
                    let _ = write!(
                        tls,
                        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nSet-Cookie: {COOKIE}; Path=/; HttpOnly\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = tls.flush();
                    tls.conn.send_close_notify();
                    let _ = tls.flush();
                });
            }
        });
        let fingerprint = presented_fingerprint(&address).unwrap();
        Self {
            address,
            fingerprint,
            calls,
        }
    }

    fn target(&self) -> Target {
        Target {
            host: self.address.clone(),
            fingerprint: self.fingerprint,
            user: "reader".into(),
            password: PASSWORD.into(),
        }
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    fn count(&self, method: &str) -> usize {
        self.calls().iter().filter(|call| *call == method).count()
    }
}

fn read_request(stream: &mut impl Read) -> Option<(String, String)> {
    let mut data = Vec::new();
    let mut chunk = [0; 4096];
    loop {
        let count = stream.read(&mut chunk).ok().filter(|count| *count > 0)?;
        data.extend_from_slice(&chunk[..count]);
        let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") else {
            continue;
        };
        let head = String::from_utf8_lossy(&data[..end]).into_owned();
        let length: usize = head
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse().ok())
            })
            .unwrap_or(0);
        if data.len() >= end + 4 + length {
            return Some((
                head,
                String::from_utf8_lossy(&data[end + 4..end + 4 + length]).into_owned(),
            ));
        }
    }
}

fn envelope(content: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><soapenv:Envelope xmlns:soapenv=\"http://schemas.xmlsoap.org/soap/envelope/\" \
         xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"><soapenv:Body><R xmlns=\"urn:vim25\">{content}</R></soapenv:Body></soapenv:Envelope>"
    )
}

fn fault(kind: &str) -> (u16, String) {
    (
        500,
        format!(
            "<soapenv:Envelope xmlns:soapenv=\"http://schemas.xmlsoap.org/soap/envelope/\"><soapenv:Body><soapenv:Fault>\
             <faultcode>ServerFaultCode</faultcode><faultstring>{PASSWORD_ECHO}</faultstring>\
             <detail><{kind} xmlns=\"urn:vim25\"/></detail></soapenv:Fault></soapenv:Body></soapenv:Envelope>"
        ),
    )
}

/// A host that repeats private input in its message must not get it into a log.
const PASSWORD_ECHO: &str = "private-echo";

const CONTENT: &str = "<returnval><rootFolder type=\"Folder\">root</rootFolder>\
    <propertyCollector type=\"PropertyCollector\">pc</propertyCollector><viewManager type=\"ViewManager\">vm</viewManager>\
    <about><fullName>VMware ESXi 7.0.3 build-1</fullName><apiType>HostAgent</apiType><apiVersion>7.0.3.0</apiVersion></about>\
    <sessionManager type=\"SessionManager\">sm</sessionManager><perfManager type=\"PerformanceManager\">pm</perfManager></returnval>";

const COUNTERS: &[&str] = &[
    "cpu.usage.average",
    "mem.consumed.average",
    "net.received.average",
    "net.transmitted.average",
    "datastore.read.average",
    "datastore.totalReadLatency.average",
    "power.power.average",
    "sys.uptime.latest",
    "cpu.usagemhz.average",
    "mem.active.average",
    "virtualDisk.write.average",
];

fn counter_id(name: &str) -> usize {
    COUNTERS
        .iter()
        .position(|counter| *counter == name)
        .unwrap()
        + 100
}

fn counters() -> String {
    let infos: String = COUNTERS
        .iter()
        .map(|name| {
            let parts: Vec<&str> = name.split('.').collect();
            format!(
                "<PerfCounterInfo><key>{}</key><nameInfo><key>{}</key></nameInfo><groupInfo><key>{}</key></groupInfo>\
                 <rollupType>{}</rollupType></PerfCounterInfo>",
                counter_id(name),
                parts[1],
                parts[0],
                parts[2]
            )
        })
        .collect();
    format!(
        "<returnval><objects><obj type=\"PerformanceManager\">pm</obj><propSet><name>perfCounter</name><val>{infos}</val></propSet></objects></returnval>"
    )
}

fn property(name: &str, value: &str) -> String {
    format!("<propSet><name>{name}</name><val>{value}</val></propSet>")
}

fn machine_object(id: &str, name: &str, uuid: &str, state: &str) -> String {
    format!(
        "<objects><obj type=\"VirtualMachine\">{id}</obj>{}{}{}{}{}{}</objects>",
        property("name", name),
        property("config.instanceUuid", uuid),
        property("config.hardware.numCPU", "4"),
        property("config.hardware.memoryMB", "8192"),
        property("runtime.powerState", state),
        property(
            "summary.storage",
            "<committed>1000</committed><uncommitted>3000</uncommitted>"
        )
    )
}

fn series(name: &str, instance: &str, value: i64) -> String {
    format!(
        "<value><id><counterId>{}</counterId><instance>{instance}</instance></id><value>{value}</value></value>",
        counter_id(name)
    )
}

/// A healthy host with one running and one stopped machine. The machines come on two pages.
fn healthy(method: &str, body: &str) -> (u16, String) {
    let content = match method {
        "RetrieveServiceContent" => CONTENT.to_owned(),
        "Login" => "<returnval><key>k</key></returnval>".into(),
        "Logout" => String::new(),
        "CreateContainerView" => "<returnval type=\"ContainerView\">view-1</returnval>".into(),
        "RetrievePropertiesEx" if body.contains("<type>PerformanceManager</type>") => counters(),
        "RetrievePropertiesEx" if body.contains("<type>HostSystem</type>") => format!(
            "<returnval><objects><obj type=\"HostSystem\">ha-host</obj>{}{}{}</objects></returnval>",
            property("name", "localhost.localdomain"),
            property(
                "summary.hardware",
                "<model>Example Tower</model><uuid>11111111-0000-0000-0000-000000000001</uuid>\
                 <memorySize>17179869184</memorySize><cpuMhz>2000</cpuMhz><numCpuCores>4</numCpuCores>"
            ),
            property(
                "runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo",
                "<HostNumericSensorInfo><name>System Board</name><currentReading>4150</currentReading>\
                 <unitModifier>-2</unitModifier><baseUnits>Degrees C</baseUnits><sensorType>temperature</sensorType></HostNumericSensorInfo>\
                 <HostNumericSensorInfo><name>Fan 1</name><currentReading>900</currentReading>\
                 <unitModifier>0</unitModifier><baseUnits>RPM</baseUnits><sensorType>fan</sensorType></HostNumericSensorInfo>"
            )
        ),
        "RetrievePropertiesEx" if body.contains("<type>VirtualMachine</type>") => format!(
            "<returnval><token>page-2</token>{}</returnval>",
            machine_object("1", "web &amp; mail", "aaaa", "poweredOn")
        ),
        "ContinueRetrievePropertiesEx" => {
            assert!(body.contains("<token>page-2</token>"));
            format!(
                "<returnval>{}</returnval>",
                machine_object("2", "spare", "bbbb", "poweredOff")
            )
        }
        "RetrievePropertiesEx" => format!(
            "<returnval><objects><obj type=\"Datastore\">ds</obj>{}{}{}{}</objects></returnval>",
            property("name", "Store"),
            property("summary.capacity", "1000"),
            property("summary.freeSpace", "250"),
            property("info", "<vmfs><uuid>vmfs-1</uuid></vmfs>")
        ),
        "QueryPerf" if body.contains("HostSystem") => format!(
            "<returnval><entity type=\"HostSystem\">ha-host</entity>{}{}{}{}{}{}{}</returnval>",
            series("cpu.usage.average", "", 1512),
            series("cpu.usage.average", "0", 1600),
            series("mem.consumed.average", "", 8_388_608),
            series("net.received.average", "", 2),
            series("net.received.average", "vmnic0", 2),
            series("datastore.read.average", "vmfs-1", 3),
            series("power.power.average", "", 0)
        ),
        "QueryPerf" => {
            assert!(
                !body.contains(">2</entity>"),
                "a stopped machine has no real-time counters"
            );
            format!(
                "<returnval><entity type=\"VirtualMachine\">1</entity>{}{}{}{}{}</returnval>",
                series("cpu.usagemhz.average", "", 1000),
                series("mem.active.average", "", 1_048_576),
                series("mem.consumed.average", "", 8_388_608),
                series("virtualDisk.write.average", "scsi0:0", 5),
                series("net.received.average", "", -1)
            )
        }
        other => panic!("unexpected method {other}"),
    };
    (200, envelope(&content))
}

fn value(metrics: &[Metric], key: &str) -> Option<f64> {
    metrics
        .iter()
        .find(|metric| metric.key == key)
        .unwrap_or_else(|| panic!("{key} is missing"))
        .value
}

fn example_host() -> Host {
    Host {
        reference: Reference {
            kind: "HostSystem".into(),
            id: "ha-host".into(),
        },
        name: "localhost.localdomain".into(),
        model: None,
        uuid: "11111111-0000-0000-0000-000000000001".into(),
        core_mhz: 2000.,
        cores: 4.,
        memory: 16. * 1024. * 1024. * 1024.,
        temperatures: Vec::new(),
    }
}

fn example_machine(uuid: &str) -> Machine {
    Machine {
        reference: Reference {
            kind: "VirtualMachine".into(),
            id: uuid.into(),
        },
        uuid: uuid.into(),
        name: "machine".into(),
        running: true,
        cpus: Some(4.),
        memory: Some(8. * 1024. * 1024. * 1024.),
        committed: Some(1.),
        uncommitted: Some(1.),
    }
}

#[test]
fn a_healthy_host_becomes_one_valid_sample() {
    let fake = FakeHost::start(healthy);
    let session = Session::open(&fake.target()).unwrap();
    assert_eq!(session.product(), "VMware ESXi 7.0.3 build-1");
    let reading = collect(&session).unwrap();
    let metrics = &reading.metrics;

    let keys: HashSet<&str> = metrics.iter().map(|metric| metric.key.as_str()).collect();
    assert_eq!(keys.len(), metrics.len(), "keys must be unique");
    assert_eq!(value(metrics, "cpu.usage"), Some(15.12));
    assert_eq!(value(metrics, "cpu.core.0"), Some(16.));
    assert_eq!(value(metrics, "memory.usage"), Some(50.));
    assert_eq!(value(metrics, "network.download"), Some(2048.));
    let store = crate::metrics::id("vmfs-1");
    assert_eq!(value(metrics, &format!("storage.{store}.usage")), Some(75.));
    assert_eq!(
        value(metrics, &format!("storage.{store}.read")),
        Some(3072.)
    );
    let sensor = crate::metrics::id("System Board");
    assert_eq!(value(metrics, &format!("temperature.{sensor}")), Some(41.5));
    assert!(
        !keys.iter().any(|key| key.starts_with("power.")),
        "a constant zero is not a measurement"
    );
    assert!(!keys.iter().any(|key| key.starts_with("gpu.")));

    assert_eq!(reading.machines.len(), 2, "both pages are read");
    let running = format!("workload.vm.{}", crate::workloads::vm_id("esxi", "aaaa"));
    let name = metrics
        .iter()
        .find(|metric| metric.key == format!("{running}.present"))
        .unwrap();
    assert_eq!((name.label.as_str(), name.value), ("web & mail", Some(1.)));
    // Half a core of four, on a host with four cores.
    assert_eq!(value(metrics, &format!("{running}.cpu.used")), Some(0.5));
    assert_eq!(value(metrics, &format!("{running}.cpu.host")), Some(12.5));
    // Given 8 GiB, actively uses 1 GiB, takes 8 of the 16 GiB of the host.
    let gib = 1024. * 1024. * 1024.;
    assert_eq!(
        value(metrics, &format!("{running}.memory.limit")),
        Some(8. * gib)
    );
    assert_eq!(value(metrics, &format!("{running}.memory.used")), Some(gib));
    assert_eq!(
        value(metrics, &format!("{running}.memory.allocated")),
        Some(12.5)
    );
    assert_eq!(value(metrics, &format!("{running}.memory.host")), Some(50.));
    assert_eq!(
        value(metrics, &format!("{running}.storage.write")),
        Some(5120.)
    );
    assert_eq!(
        value(metrics, &format!("{running}.storage.capacity")),
        Some(4000.)
    );
    assert_eq!(
        value(metrics, &format!("{running}.network.rx")),
        None,
        "-1 means that ESXi has no value"
    );

    let stopped = format!("workload.vm.{}", crate::workloads::vm_id("esxi", "bbbb"));
    assert_eq!(value(metrics, &format!("{stopped}.present")), Some(0.));
    assert_eq!(
        value(metrics, &format!("{stopped}.memory.limit")),
        Some(8. * gib)
    );
    let load = metrics
        .iter()
        .find(|metric| metric.key == format!("{stopped}.cpu.used"))
        .unwrap();
    assert_eq!(load.value, None);
    assert_eq!(load.reason, Some("The virtual machine is not running."));

    drop(session);
    assert_eq!(fake.calls().last().map(String::as_str), Some("Logout"));
}

#[test]
fn every_call_only_reads() {
    let reference = Reference {
        kind: "K".into(),
        id: "1".into(),
    };
    let r = &reference;
    let requests = [
        Request::ServiceContent,
        Request::Login {
            manager: r,
            user: "",
            password: "",
        },
        Request::Logout { manager: r },
        Request::CreateView {
            manager: r,
            root: r,
        },
        Request::ReadView {
            collector: r,
            view: r,
            kind: "K",
            paths: &[],
        },
        Request::ReadCounters {
            collector: r,
            performance: r,
        },
        Request::NextPage {
            collector: r,
            token: "",
        },
        Request::LatestValues {
            performance: r,
            entities: &[],
            counters: &[],
        },
    ];
    let methods: Vec<&str> = requests
        .iter()
        .map(|request| {
            // A new variant does not compile here until it was looked at.
            match request {
                Request::ServiceContent
                | Request::Login { .. }
                | Request::Logout { .. }
                | Request::CreateView { .. }
                | Request::ReadView { .. }
                | Request::ReadCounters { .. }
                | Request::NextPage { .. }
                | Request::LatestValues { .. } => request.method(),
            }
        })
        .collect();
    assert_eq!(
        methods,
        [
            "RetrieveServiceContent",
            "Login",
            "Logout",
            "CreateContainerView",
            "RetrievePropertiesEx",
            "RetrievePropertiesEx",
            "ContinueRetrievePropertiesEx",
            "QueryPerf"
        ]
    );
}

#[test]
fn special_characters_of_the_password_arrive_unchanged() {
    let fake = FakeHost::start(|method, body| {
        if method == "Login" {
            let document = roxmltree::Document::parse(body).unwrap();
            let password = document
                .descendants()
                .find(|node| node.has_tag_name(("urn:vim25", "password")))
                .and_then(|node| node.text());
            assert_eq!(password, Some(PASSWORD));
        }
        healthy(method, body)
    });
    Session::open(&fake.target()).unwrap();
    assert_eq!(fake.count("Login"), 1);
}

#[test]
fn a_refused_login_is_tried_once_and_leaks_nothing() {
    let fake = FakeHost::start(|method, body| match method {
        "Login" => fault("InvalidLoginFault"),
        _ => healthy(method, body),
    });
    let failure = Session::open(&fake.target()).err().unwrap();
    assert_eq!(failure, Failure::Rejected);
    assert_eq!(fake.count("Login"), 1);
    let printed = format!("{failure} {failure:?}");
    assert!(!printed.contains(PASSWORD) && !printed.contains(PASSWORD_ECHO));
}

#[test]
fn another_certificate_stops_before_anything_is_sent() {
    let fake = FakeHost::start(healthy);
    let mut target = fake.target();
    target.fingerprint = Fingerprint::parse(&"ab".repeat(32)).unwrap();
    let failure = Session::open(&target).err().unwrap();
    assert_eq!(failure, Failure::Certificate(fake.fingerprint));
    assert!(fake.calls().is_empty());
}

#[test]
fn unusable_answers_are_failures() {
    let cut = FakeHost::start(|method, body| match method {
        "RetrieveServiceContent" => (200, "<a><b>".into()),
        _ => healthy(method, body),
    });
    assert!(matches!(
        Session::open(&cut.target()).err(),
        Some(Failure::Protocol(_))
    ));
    let center = FakeHost::start(|_, _| {
        (
            200,
            envelope(&CONTENT.replace("HostAgent", "VirtualCenter")),
        )
    });
    let failure = Session::open(&center.target()).err().unwrap().to_string();
    assert!(failure.contains("vCenter"), "{failure}");
    let denied = FakeHost::start(|method, body| match method {
        "CreateContainerView" => fault("NoPermissionFault"),
        _ => healthy(method, body),
    });
    let failure = Session::open(&denied.target()).err().unwrap();
    assert_eq!(failure, Failure::Protocol("NoPermissionFault".into()));
    assert!(!failure.to_string().contains(PASSWORD_ECHO));
}

#[test]
fn hosts_are_plain_addresses() {
    for host in [
        "user:secret@host",
        "host/other",
        "host?x=1",
        "host#x",
        "",
        "a b",
    ] {
        assert!(
            matches!(presented_fingerprint(host), Err(Failure::Protocol(_))),
            "{host}"
        );
    }
}

#[test]
fn fingerprints_are_read_with_and_without_colons() {
    let fingerprint = Fingerprint::parse(&"0aF1".repeat(16)).unwrap();
    assert!(fingerprint.to_string().starts_with("0A:F1:"));
    assert_eq!(
        Fingerprint::parse(&fingerprint.to_string()),
        Some(fingerprint)
    );
    assert_eq!(Fingerprint::parse("0a"), None);
    assert_eq!(Fingerprint::parse(&"zz".repeat(32)), None);
    assert_eq!(Fingerprint::parse(&"é".repeat(32)), None);
}

#[test]
fn a_new_name_keeps_the_history_of_a_machine() {
    let host = example_host();
    let mut machine = example_machine("aaaa");
    let before = machine_metrics(&host, &machine, None);
    machine.name = "renamed".into();
    let after = machine_metrics(&host, &machine, None);
    assert_eq!(before[0].key, after[0].key);
    assert_eq!(after[0].label, "renamed");
}

#[test]
fn the_largest_host_fits_into_one_sample() {
    let host = example_host();
    let values: Vec<(String, f64)> = (0..256).map(|core| (core.to_string(), 1.)).collect();
    let values: Vec<(&str, &str, f64)> = values
        .iter()
        .map(|(core, value)| ("cpu.usage.average", core.as_str(), *value))
        .collect();
    let stores: Vec<Datastore> = (0..64)
        .map(|index| Datastore {
            uuid: format!("store-{index}"),
            name: format!("store {index}"),
            capacity: 1.,
            free: 0.,
        })
        .collect();
    let mut count = host_metrics(&host, &stores, &Samples::from_values(&values)).len();
    // Four more activity values per datastore.
    count += stores.len() * 4;
    for index in 0..128 {
        count += machine_metrics(&host, &example_machine(&index.to_string()), None).len();
    }
    assert!(count <= 4096, "{count} metrics");
}

#[test]
fn hosts_with_the_default_name_stay_apart() {
    let first = example_host();
    let mut second = example_host();
    second.uuid = "22222222-0000-0000-0000-000000000002".into();
    let one = identity_metadata(&first, "VMware ESXi", "a");
    let two = identity_metadata(&second, "VMware ESXi", "a");
    assert_eq!(one["platform"], "esxi");
    assert_ne!(one["hostname"], two["hostname"]);
    assert!(!one.to_string().contains(&first.uuid));
    assert_eq!(display_name(None, &first).unwrap(), "ESXi");
    assert_eq!(display_name(Some(" Lab ".into()), &first).unwrap(), "Lab");
    assert!(display_name(Some(" ".into()), &first).is_err());
}

#[test]
fn failed_polls_back_off() {
    assert_eq!(backoff(1), POLL_INTERVAL);
    assert_eq!(backoff(2), POLL_INTERVAL * 2);
    assert_eq!(backoff(u32::MAX), MAX_BACKOFF);
}

fn save(directory: &std::path::Path, fake: &FakeHost) {
    let config = Config {
        host: fake.address.clone(),
        fingerprint: fake.fingerprint.to_string(),
        user: "reader".into(),
        password: PASSWORD.into(),
    };
    std::fs::write(
        directory.join(CONFIG_FILE),
        serde_json::to_vec(&config).unwrap(),
    )
    .unwrap();
}

#[test]
fn a_refused_login_waits_for_new_settings() {
    let fake = FakeHost::start(|method, body| match method {
        "Login" => fault("InvalidLoginFault"),
        _ => healthy(method, body),
    });
    let directory = tempfile::tempdir().unwrap();
    save(directory.path(), &fake);
    let mut source = Source::new(directory.path());
    let start = Instant::now();
    for hour in 0..5 {
        source.refresh(start + Duration::from_secs(3600 * hour));
    }
    assert_eq!(fake.count("Login"), 1, "more attempts lock the account");
    assert!(source.current(start).is_none());

    let file = std::fs::File::options()
        .write(true)
        .open(directory.path().join(CONFIG_FILE))
        .unwrap();
    file.set_modified(std::time::SystemTime::now() + Duration::from_secs(60))
        .unwrap();
    source.refresh(start + Duration::from_secs(3600 * 6));
    assert_eq!(fake.count("Login"), 2);
}

#[test]
fn an_expired_session_is_opened_again_and_old_values_are_not_repeated_for_long() {
    let expire = Arc::new(Mutex::new(false));
    let flag = Arc::clone(&expire);
    let fake = FakeHost::start(move |method, body| {
        if method == "Login" {
            *flag.lock().unwrap() = false;
        }
        if method == "RetrievePropertiesEx" && *flag.lock().unwrap() {
            return fault("NotAuthenticatedFault");
        }
        healthy(method, body)
    });
    let directory = tempfile::tempdir().unwrap();
    save(directory.path(), &fake);
    let mut source = Source::new(directory.path());
    let start = Instant::now();
    source.refresh(start);
    assert!(source.current(start).is_some());
    source.refresh(start + Duration::from_secs(10));
    assert_eq!(fake.count("Login"), 1);
    assert_eq!(fake.count("CreateContainerView"), 1);

    *expire.lock().unwrap() = true;
    let later = start + Duration::from_secs(20);
    source.refresh(later);
    assert_eq!(fake.count("Login"), 2);
    assert!(source.current(later + READING_MAX_AGE).is_some());
    assert!(
        source
            .current(later + READING_MAX_AGE + Duration::from_secs(1))
            .is_none(),
        "a silent host must turn offline"
    );
}

#[test]
fn a_damaged_settings_file_does_not_show_its_content() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join(CONFIG_FILE),
        format!("{{\"password\":\"{PASSWORD_ECHO}\", broken"),
    )
    .unwrap();
    let error = format!("{:?}", Config::load(directory.path()).err().unwrap());
    assert!(!error.contains(PASSWORD_ECHO), "{error}");
}

/// An invented fingerprint of the right shape: 32 bytes in colon-separated hex.
fn invented_fingerprint() -> String {
    vec!["AB"; 32].join(":")
}

#[test]
fn only_yes_answers_trust_the_certificate() {
    for answer in ["y\n", "Y", " yes \r\n", "YES\n"] {
        assert!(trusted(answer), "{answer:?}");
    }
    for answer in [
        "", "\n", "n\n", "no\n", "ye\n", "yess\n", "y e s\n", "sure\n",
    ] {
        assert!(!trusted(answer), "{answer:?}");
    }
}

#[test]
fn the_trust_prompt_shows_the_fingerprint_and_where_to_compare_it() {
    let seen = invented_fingerprint();
    let mut output = Vec::new();
    let trust =
        confirm_fingerprint(&mut "yes\n".as_bytes(), &mut output, "esxi.example", &seen).unwrap();
    let text = String::from_utf8(output).unwrap();
    assert!(trust);
    assert!(text.contains(&seen), "{text}");
    assert!(text.contains("Host > Manage > Security & users > Certificates"));
    assert!(text.ends_with("Trust this certificate? [y/N] "), "{text}");
}

#[test]
fn the_end_of_input_does_not_trust_the_certificate() {
    let trust = confirm_fingerprint(
        &mut "".as_bytes(),
        &mut Vec::<u8>::new(),
        "esxi.example",
        &invented_fingerprint(),
    )
    .unwrap();
    assert!(!trust);
}

#[test]
fn without_a_terminal_setup_refuses_before_it_connects() {
    let connection = Connection {
        host: "esxi.example".into(),
        user: "nodestats".into(),
        password_file: None,
        fingerprint: None,
    };
    let error = connection.config_with(false).err().unwrap();
    assert!(error.to_string().contains("--password-file"), "{error}");
}

#[test]
fn without_a_terminal_the_refusal_names_the_fingerprint_to_pin() {
    let seen = invented_fingerprint();
    let text = untrusted("esxi.example", &seen).to_string();
    assert!(text.contains(&seen), "{text}");
    assert!(text.contains("--fingerprint"), "{text}");
}

#[test]
fn a_paired_directory_does_not_need_the_lock() {
    let directory = tempfile::tempdir().unwrap();
    let _running = crate::lock_state(directory.path()).unwrap();
    assert!(
        setup_lock(directory.path()).is_err(),
        "a new pairing must not race the collector"
    );
    std::fs::write(directory.path().join("identity.json"), "{}").unwrap();
    assert!(setup_lock(directory.path()).unwrap().is_none());
}

#[test]
fn the_service_is_named_by_the_default_state_directory_or_a_hash_of_a_custom_one() {
    let default = Path::new("/home/a/.config/NodeStats-esxi/0123456789abcdef");
    assert_eq!(
        service_unit(default, false).unwrap(),
        "nodestats-esxi-0123456789abcdef.service"
    );
    let custom = service_unit(Path::new("/srv/esxi state"), true).unwrap();
    let id = custom
        .strip_prefix("nodestats-esxi-")
        .and_then(|rest| rest.strip_suffix(".service"))
        .unwrap();
    assert_eq!(id, vm_id("esxi-state", "/srv/esxi state"));
    assert_eq!(id.len(), 16);
    assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()), "{id}");
}
