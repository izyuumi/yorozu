use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub channel: String,
    pub thread_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJob {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub schedule: Value,
    pub schedule_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,
}

impl CronJob {
    pub fn conv_id(&self) -> Option<&str> {
        self.delivery
            .as_ref()
            .filter(|d| d.channel == "yorozu" && crate::model::valid_id(&d.thread_id))
            .map(|d| d.thread_id.as_str())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CronList {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<Vec<CronJob>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    Day,
    Hour,
    Minute,
    Second,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Kind {
    Once,
    Every { n: i64, unit: Unit },
    Hourly { minute: u8 },
    Daily { hour: u8, minute: u8 },
    Weekdays { hour: u8, minute: u8 },
    Weekly { weekday: u8, hour: u8, minute: u8 },
    Monthly { day: u8, hour: u8, minute: u8 },
    OnExit,
    Stream,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    #[serde(flatten)]
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

impl From<Kind> for Schedule {
    fn from(kind: Kind) -> Self {
        Self {
            kind,
            time_zone: None,
        }
    }
}

const UNITS: [(i64, Unit); 4] = [
    (86_400_000, Unit::Day),
    (3_600_000, Unit::Hour),
    (60_000, Unit::Minute),
    (1_000, Unit::Second),
];

impl Schedule {
    pub fn parse(schedule: &Value) -> Option<Self> {
        let fields = schedule.as_object()?;
        match fields.get("kind")?.as_str()? {
            "at" => Some(Kind::Once.into()),
            "every" => {
                let ms = fields.get("everyMs")?.as_f64()?;
                if ms <= 0.0 || ms >= 1e15 || ms.fract() != 0.0 {
                    return None;
                }
                let ms = ms as i64;
                let (size, unit) = UNITS.into_iter().find(|(size, _)| ms % size == 0)?;
                let n = ms / size;
                Some(Kind::Every { n, unit }.into())
            }
            "cron" => {
                let kind = cron(fields.get("expr")?.as_str()?)?;
                let time_zone = fields
                    .get("tz")
                    .and_then(Value::as_str)
                    .filter(|tz| !tz.is_empty())
                    .map(str::to_owned);
                Some(Self { kind, time_zone })
            }
            "on-exit" => Some(Kind::OnExit.into()),
            "stream" => Some(Kind::Stream.into()),
            _ => None,
        }
    }
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn num(s: &str) -> Option<u8> {
    if s.len() <= 2 && digits(s) {
        s.parse().ok()
    } else {
        None
    }
}

fn cron(expr: &str) -> Option<Kind> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    let [min, hour, dom, month, dow] = fields[..] else {
        return None;
    };
    if [hour, dom, month, dow].iter().all(|s| *s == "*") {
        if let Some(step) = min.strip_prefix("*/") {
            let n: i64 = step.parse().ok().filter(|n| *n > 0)?;
            return digits(step).then_some(Kind::Every {
                n,
                unit: Unit::Minute,
            });
        }
        let minute = num(min).filter(|m| *m < 60)?;
        return Some(Kind::Hourly { minute });
    }
    let (minute, hour) = (num(min)?, num(hour)?);
    if month != "*" || minute >= 60 || hour >= 24 {
        return None;
    }
    match (dom, dow) {
        ("*", "*") => Some(Kind::Daily { hour, minute }),
        ("*", "1-5" | "MON-FRI") => Some(Kind::Weekdays { hour, minute }),
        ("*", d) if d.len() == 1 => {
            let weekday = num(d).filter(|d| *d <= 7)? % 7;
            Some(Kind::Weekly {
                weekday,
                hour,
                minute,
            })
        }
        (d, "*") => {
            let day = num(d).filter(|d| (1..=31).contains(d))?;
            Some(Kind::Monthly { day, hour, minute })
        }
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub schedule: Option<Schedule>,
    pub schedule_text: String,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
    pub conv_id: Option<String>,
}

impl From<&CronJob> for JobView {
    fn from(job: &CronJob) -> Self {
        Self {
            id: job.id.clone(),
            name: job.name.clone(),
            enabled: job.enabled,
            schedule: Schedule::parse(&job.schedule),
            schedule_text: job.schedule_text.clone(),
            next_run_at: job.next_run_at,
            last_run_at: job.last_run_at,
            last_status: job.last_status.clone(),
            last_error: job.last_error.clone(),
            conv_id: job.conv_id().map(str::to_owned),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronsView {
    pub jobs: Option<Vec<JobView>>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub jobs: Option<Vec<CronJob>>,
    pub error: Option<String>,
}

impl State {
    pub fn answer(&mut self, list: CronList) -> bool {
        if list.jobs.is_none() && list.error.is_none() {
            return false;
        }
        if list.error.is_none() {
            self.jobs = list.jobs;
        }
        self.error = list.error;
        true
    }
    pub fn session_lost(&mut self) {
        self.error = None;
    }
    pub fn view(&self) -> Option<CronsView> {
        let jobs = self.jobs.as_ref();
        let jobs = jobs.map(|jobs| jobs.iter().map(JobView::from).collect());
        (jobs.is_some() || self.error.is_some()).then(|| CronsView {
            jobs,
            error: self.error.clone(),
        })
    }
}
