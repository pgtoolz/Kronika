//! S3 requests for archive objects and catalogs.

use std::{fs::File, ops::Range, time::Duration};

use aws_sdk_s3::{
    Client,
    config::{BehaviorVersion, Region, retry::RetryConfig, timeout::TimeoutConfig},
    error::{ProvideErrorMetadata, SdkError},
    primitives::{ByteStream, Length},
    types::{ChecksumAlgorithm, ChecksumMode},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest as _, Sha256};

use super::{
    S3Config,
    upload::{CreateOutcome, IO_BUFFER_SIZE, PreparedFile, UploadError, prepare_file},
};
use crate::transport::{
    DownloadedObject, ExactLength, GetOutcome, ListEntry, ListPage, ObjectVersion, TransportError,
    VersionedBytes, checked_range,
};
use tokio::io::AsyncWriteExt as _;

const MAX_SINGLE_PUT_LEN: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub(crate) struct S3Transport {
    client: Client,
    bucket: String,
    attempt_timeout: Duration,
}

impl S3Transport {
    pub(crate) async fn connect(
        config: &S3Config,
        bucket: impl Into<String>,
        attempt_timeout: Duration,
    ) -> Self {
        let mut loader = aws_config::defaults(BehaviorVersion::latest())
            .region(Region::new(config.region.clone()))
            .retry_config(RetryConfig::standard().with_max_attempts(1))
            .timeout_config(timeout_config(attempt_timeout));
        if let Some(endpoint) = &config.endpoint {
            loader = loader.endpoint_url(endpoint.clone());
        }
        let shared = loader.load().await;
        let client = Client::from_conf(
            aws_sdk_s3::config::Builder::from(&shared)
                .force_path_style(config.force_path_style())
                .build(),
        );
        Self {
            client,
            bucket: bucket.into(),
            attempt_timeout,
        }
    }

    #[cfg(test)]
    pub(crate) fn connect_test(endpoint: &str, bucket: &str, attempt_timeout: Duration) -> Self {
        let config = aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new("us-east-1"))
            .credentials_provider(aws_sdk_s3::config::Credentials::new(
                "test-access-key",
                "test-secret-key",
                None,
                None,
                "archive-read-test",
            ))
            .endpoint_url(endpoint)
            .force_path_style(true)
            .retry_config(RetryConfig::standard().with_max_attempts(1))
            .timeout_config(timeout_config(attempt_timeout))
            .build();
        Self {
            client: Client::from_conf(config),
            bucket: bucket.to_owned(),
            attempt_timeout,
        }
    }
    pub(crate) async fn create_only(
        &self,
        key: &str,
        file: File,
    ) -> Result<CreateOutcome, UploadError> {
        let deadline = tokio::time::Instant::now() + self.attempt_timeout;
        let prepared = prepare_file(file, deadline, MAX_SINGLE_PUT_LEN).await?;
        tokio::time::timeout_at(deadline, self.put_and_verify(key, prepared))
            .await
            .map_err(|_error| UploadError::Unverified)?
    }
    pub(crate) async fn create_prepared(
        &self,
        key: &str,
        prepared: PreparedFile,
    ) -> Result<CreateOutcome, UploadError> {
        let deadline = tokio::time::Instant::now() + self.attempt_timeout;
        tokio::time::timeout_at(deadline, self.put_and_verify(key, prepared))
            .await
            .map_err(|_error| UploadError::Unverified)?
    }

    async fn put_and_verify(
        &self,
        key: &str,
        prepared: PreparedFile,
    ) -> Result<CreateOutcome, UploadError> {
        let PreparedFile {
            file, len, sha256, ..
        } = prepared;
        let content_length = i64::try_from(len).map_err(|_error| UploadError::Unverified)?;
        let checksum = STANDARD.encode(sha256);
        let body = ByteStream::read_from()
            .file(tokio::fs::File::from_std(file))
            .length(Length::Exact(len))
            .buffer_size(IO_BUFFER_SIZE)
            .build()
            .await
            .map_err(|_error| UploadError::Unverified)?;
        let result = self
            .client
            .put_object()
            .bucket(&self.bucket)
            .key(key)
            .body(body)
            .content_length(content_length)
            .if_none_match("*")
            .checksum_algorithm(ChecksumAlgorithm::Sha256)
            .checksum_sha256(&checksum)
            .send()
            .await;
        match result {
            Ok(output) if output.checksum_sha256() == Some(checksum.as_str()) => {
                Ok(CreateOutcome::Created)
            }
            Ok(_) => {
                self.verify_existing(key, len, sha256).await?;
                Ok(CreateOutcome::Created)
            }
            Err(_) => {
                // A failed PUT can still leave the expected bytes at this key.
                self.verify_existing(key, len, sha256).await?;
                Ok(CreateOutcome::VerifiedExisting)
            }
        }
    }

    async fn verify_existing(
        &self,
        key: &str,
        expected_len: u64,
        expected_sha256: [u8; 32],
    ) -> Result<(), UploadError> {
        let output = self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(key)
            .checksum_mode(ChecksumMode::Enabled)
            .send()
            .await
            .map_err(|_error| UploadError::Unverified)?;
        if output.content_range().is_some() {
            return Err(UploadError::Unverified);
        }
        if let Some(remote_len) = output.content_length {
            let remote_len = u64::try_from(remote_len).map_err(|_error| UploadError::Unverified)?;
            if remote_len != expected_len {
                return Err(UploadError::Conflict);
            }
        }
        let mut body = output.body;
        let mut hasher = Sha256::new();
        let mut actual_len = 0_u64;
        while let Some(chunk) = body
            .try_next()
            .await
            .map_err(|_error| UploadError::Unverified)?
        {
            actual_len = actual_len
                .checked_add(chunk.len() as u64)
                .ok_or(UploadError::Unverified)?;
            if actual_len > expected_len {
                return Err(UploadError::Conflict);
            }
            hasher.update(chunk);
        }
        if actual_len != expected_len || hasher.finalize().as_slice() != expected_sha256 {
            return Err(UploadError::Conflict);
        }
        Ok(())
    }

    pub(crate) async fn get_object(
        &self,
        key: &str,
        max_bytes: usize,
        if_none_match: Option<&ObjectVersion>,
    ) -> Result<GetOutcome, TransportError> {
        tokio::time::timeout(self.attempt_timeout, async {
            let mut request = self.client.get_object().bucket(&self.bucket).key(key);
            if let Some(version) = if_none_match {
                request = request.if_none_match(version.as_str());
            }
            let output = match request.send().await {
                Ok(output) => output,
                Err(error) if classify_s3_error(&error) == TransportError::NotModified => {
                    return Ok(GetOutcome::NotModified);
                }
                Err(error) => return Err(classify_s3_error(&error)),
            };
            if output.content_range().is_some() {
                return Err(TransportError::InvalidResponse);
            }
            let limit = u64::try_from(max_bytes).map_err(|_error| TransportError::SizeLimit)?;
            if let Some(len) = output.content_length {
                let len = u64::try_from(len).map_err(|_error| TransportError::InvalidResponse)?;
                if len > limit {
                    return Err(TransportError::SizeLimit);
                }
            }
            let version = required_version(output.e_tag)?;
            let mut length = ExactLength::new(limit);
            let mut bytes = Vec::new();
            let mut body = output.body;
            while let Some(chunk) = body
                .try_next()
                .await
                .map_err(|_error| TransportError::Unavailable)?
            {
                length.add(chunk.len())?;
                bytes.extend_from_slice(&chunk);
            }
            Ok(GetOutcome::Object(VersionedBytes { bytes, version }))
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }

    pub(crate) async fn get_range(
        &self,
        key: &str,
        object_len: u64,
        range: Range<u64>,
        expected_version: &ObjectVersion,
    ) -> Result<VersionedBytes, TransportError> {
        let range_len = checked_range(range.clone(), object_len)?;
        tokio::time::timeout(self.attempt_timeout, async {
            let output = self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(key)
                .range(format!("bytes={}-{}", range.start, range.end - 1))
                .if_match(expected_version.as_str())
                .send()
                .await
                .map_err(|error| classify_s3_error(&error))?;
            let content_range = output
                .content_range()
                .ok_or(TransportError::InvalidResponse)?;
            let parsed =
                parse_content_range(content_range).ok_or(TransportError::InvalidResponse)?;
            if parsed != (range.start, range.end - 1, object_len)
                || output.e_tag.as_deref() != Some(expected_version.as_str())
            {
                return Err(TransportError::InvalidResponse);
            }
            if let Some(len) = output.content_length {
                let len = u64::try_from(len).map_err(|_error| TransportError::InvalidResponse)?;
                if len != range_len {
                    return Err(TransportError::InvalidResponse);
                }
            }
            let version = required_version(output.e_tag)?;
            let mut length = ExactLength::new(range_len);
            let mut bytes = Vec::new();
            let mut body = output.body;
            while let Some(chunk) = body
                .try_next()
                .await
                .map_err(|_error| TransportError::Unavailable)?
            {
                length.add(chunk.len())?;
                bytes.extend_from_slice(&chunk);
            }
            length.finish()?;
            Ok(VersionedBytes { bytes, version })
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }

    pub(crate) async fn download<W: tokio::io::AsyncWrite + Unpin>(
        &self,
        key: &str,
        expected_len: u64,
        writer: &mut W,
    ) -> Result<DownloadedObject, TransportError> {
        tokio::time::timeout(self.attempt_timeout, async {
            let output = self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(key)
                .send()
                .await
                .map_err(|error| classify_s3_error(&error))?;
            if output.content_range().is_some() {
                return Err(TransportError::InvalidResponse);
            }
            if let Some(len) = output.content_length {
                let len = u64::try_from(len).map_err(|_error| TransportError::InvalidResponse)?;
                match len.cmp(&expected_len) {
                    std::cmp::Ordering::Greater => return Err(TransportError::SizeLimit),
                    std::cmp::Ordering::Less => return Err(TransportError::UnexpectedLength),
                    std::cmp::Ordering::Equal => {}
                }
            }
            let version = required_version(output.e_tag)?;
            let mut length = ExactLength::new(expected_len);
            let mut hasher = Sha256::new();
            let mut body = output.body;
            while let Some(chunk) = body
                .try_next()
                .await
                .map_err(|_error| TransportError::Unavailable)?
            {
                length.add(chunk.len())?;
                hasher.update(&chunk);
                writer
                    .write_all(&chunk)
                    .await
                    .map_err(|_error| TransportError::Io)?;
            }
            length.finish()?;
            writer.flush().await.map_err(|_error| TransportError::Io)?;
            Ok(DownloadedObject {
                version,
                sha256: hasher.finalize().into(),
            })
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }

    pub(crate) async fn write_index(
        &self,
        key: &str,
        bytes: Vec<u8>,
        expected_version: Option<&ObjectVersion>,
    ) -> Result<ObjectVersion, TransportError> {
        tokio::time::timeout(self.attempt_timeout, async {
            let content_length =
                i64::try_from(bytes.len()).map_err(|_error| TransportError::SizeLimit)?;
            let mut request = self
                .client
                .put_object()
                .bucket(&self.bucket)
                .key(key)
                .body(ByteStream::from(bytes))
                .content_length(content_length);
            request = match expected_version {
                Some(version) => request.if_match(version.as_str()),
                None => request.if_none_match("*"),
            };
            let output = request
                .send()
                .await
                .map_err(|error| classify_s3_error(&error))?;
            required_version(output.e_tag)
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }

    pub(crate) async fn list_page(
        &self,
        source_prefix: &str,
        continuation: Option<&str>,
    ) -> Result<ListPage, TransportError> {
        tokio::time::timeout(self.attempt_timeout, async {
            let mut request = self
                .client
                .list_objects_v2()
                .bucket(&self.bucket)
                .prefix(format!("{source_prefix}/"));
            if let Some(token) = continuation {
                request = request.continuation_token(token);
            }
            let output = request
                .send()
                .await
                .map_err(|error| classify_s3_error(&error))?;
            let mut entries = Vec::with_capacity(output.contents().len());
            for object in output.contents() {
                let key = object
                    .key()
                    .ok_or(TransportError::InvalidResponse)?
                    .to_owned();
                let size = object
                    .size()
                    .and_then(|size| u64::try_from(size).ok())
                    .ok_or(TransportError::InvalidResponse)?;
                let version = required_version(object.e_tag().map(str::to_owned))?;
                entries.push(ListEntry { key, size, version });
            }
            Ok(ListPage {
                entries,
                next_token: next_page_token(
                    output.is_truncated,
                    output.next_continuation_token(),
                    continuation,
                )?,
            })
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }
}

fn next_page_token(
    truncated: Option<bool>,
    token: Option<&str>,
    current: Option<&str>,
) -> Result<Option<String>, TransportError> {
    match (truncated, token.filter(|token| !token.is_empty())) {
        (Some(true), Some(token)) if Some(token) != current => Ok(Some(token.to_owned())),
        (Some(false), None) => Ok(None),
        _ => Err(TransportError::InvalidResponse),
    }
}

fn timeout_config(timeout: Duration) -> TimeoutConfig {
    TimeoutConfig::builder()
        .connect_timeout(timeout)
        .read_timeout(timeout)
        .operation_attempt_timeout(timeout)
        .build()
}

fn required_version(version: Option<String>) -> Result<ObjectVersion, TransportError> {
    version
        .filter(|version| !version.is_empty())
        .map(ObjectVersion)
        .ok_or(TransportError::InvalidResponse)
}

fn classify_s3_error<E>(error: &SdkError<E>) -> TransportError
where
    E: ProvideErrorMetadata,
{
    let code = error.as_service_error().and_then(|error| error.code());
    let status = error
        .raw_response()
        .map(|response| response.status().as_u16());
    if code == Some("InvalidObjectState") {
        return TransportError::Cold;
    }
    match (code, status) {
        _ if status == Some(304) => TransportError::NotModified,
        _ if status == Some(412) => TransportError::PreconditionFailed,
        _ if code == Some("NoSuchBucket") => TransportError::Unavailable,

        _ if status == Some(404) || code == Some("NoSuchKey") => TransportError::NotFound,
        _ if status == Some(403) || code == Some("AccessDenied") => TransportError::AccessDenied,
        _ => TransportError::Unavailable,
    }
}

fn parse_content_range(value: &str) -> Option<(u64, u64, u64)> {
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.parse().ok()?;
    let end = end.parse().ok()?;
    let total = total.parse().ok()?;
    (start <= end).then_some((start, end, total))
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        convert::Infallible,
        env,
        fmt::Write as _,
        fs,
        path::PathBuf,
        sync::{Arc, Mutex},
        time::{SystemTime, UNIX_EPOCH},
    };

    use aws_sdk_s3::config::Credentials;
    use bytes::Bytes;
    use http_body_util::{BodyExt as _, Full};
    use hyper::{
        Method, Request, Response, StatusCode, body::Incoming, server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use tempfile::TempDir;

    use super::*;
    use crate::test_support::parse_range;

    const CONTENT: &[u8] = b"same-length-A";
    const CONFLICT: &[u8] = b"same-length-B";
    const BUCKET: &str = "kronika-transport-test";

    #[test]
    fn list_tokens_must_be_consistent_with_truncation() {
        assert_eq!(
            next_page_token(Some(true), Some("next"), None),
            Ok(Some("next".to_owned()))
        );
        assert_eq!(next_page_token(Some(false), None, Some("next")), Ok(None));
        for result in [
            next_page_token(Some(true), None, None),
            next_page_token(Some(true), Some(""), None),
            next_page_token(Some(false), Some("next"), None),
            next_page_token(None, None, None),
            next_page_token(Some(true), Some("next"), Some("next")),
        ] {
            assert_eq!(result, Err(TransportError::InvalidResponse));
        }
    }

    #[derive(Debug, Clone)]
    struct RecordedRequest {
        method: Method,
        uri: String,
        if_none_match: Option<String>,
        if_match: Option<String>,
        range: Option<String>,
        content_length: Option<String>,
        decoded_content_length: Option<String>,
        checksum_sha256: Option<String>,
    }

    #[derive(Clone)]
    struct MockObject {
        body: Bytes,
        version: u64,
    }

    #[derive(Default)]
    #[allow(
        clippy::struct_excessive_bools,
        reason = "independent HTTP response switches"
    )]
    struct MockState {
        objects: HashMap<String, MockObject>,
        requests: Vec<RecordedRequest>,
        deny_get: bool,
        cold_get: bool,
        unavailable_get: bool,
        no_such_bucket: bool,
        short_body: bool,
        ignore_range: bool,
        content_range_on_get: bool,
        hold_put_response: bool,
    }
    struct MockServer {
        endpoint: String,
        state: Arc<Mutex<MockState>>,
        accept_task: tokio::task::JoinHandle<()>,
    }

    impl MockServer {
        async fn start() -> Self {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("bind mock S3");
            let endpoint = format!("http://{}", listener.local_addr().expect("mock address"));
            let state = Arc::new(Mutex::new(MockState::default()));
            let accept_state = Arc::clone(&state);
            let accept_task = tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let state = Arc::clone(&accept_state);
                    tokio::spawn(async move {
                        let service =
                            service_fn(move |request| handle_request(Arc::clone(&state), request));
                        let _connection = http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), service)
                            .await;
                    });
                }
            });
            Self {
                endpoint,
                state,
                accept_task,
            }
        }

        fn transport(&self, attempt_timeout: Duration) -> S3Transport {
            let config = aws_sdk_s3::Config::builder()
                .behavior_version(BehaviorVersion::latest())
                .region(Region::new("us-east-1"))
                .credentials_provider(Credentials::new(
                    "test-access-key",
                    "test-secret-key",
                    None,
                    None,
                    "loopback-test",
                ))
                .endpoint_url(&self.endpoint)
                .force_path_style(true)
                .retry_config(RetryConfig::standard().with_max_attempts(1))
                .timeout_config(timeout_config(attempt_timeout))
                .build();
            S3Transport {
                client: Client::from_conf(config),
                bucket: BUCKET.to_owned(),
                attempt_timeout,
            }
        }

        fn insert(&self, key: &str, bytes: &[u8]) {
            self.state.lock().expect("mock state").objects.insert(
                key.to_owned(),
                MockObject {
                    body: Bytes::copy_from_slice(bytes),
                    version: 1,
                },
            );
        }

        fn requests(&self) -> Vec<RecordedRequest> {
            self.state.lock().expect("mock state").requests.clone()
        }

        fn put_count(&self) -> usize {
            self.requests()
                .iter()
                .filter(|request| request.method == Method::PUT)
                .count()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.accept_task.abort();
        }
    }

    #[allow(
        clippy::too_many_lines,
        reason = "keep the real SDK HTTP exchange in one mock"
    )]
    async fn handle_request(
        state: Arc<Mutex<MockState>>,
        request: Request<Incoming>,
    ) -> Result<Response<Full<Bytes>>, Infallible> {
        let method = request.method().clone();
        let path = request.uri().path().to_owned();
        let header = |name: &str| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        };
        let uri = request.uri().to_string();
        let mut recorded = RecordedRequest {
            method: method.clone(),
            uri,
            if_none_match: header("if-none-match"),
            if_match: header("if-match"),
            range: header("range"),
            content_length: header("content-length"),
            decoded_content_length: header("x-amz-decoded-content-length"),
            checksum_sha256: header("x-amz-checksum-sha256"),
        };
        let Ok(collected) = request.into_body().collect().await else {
            return Ok(response(StatusCode::BAD_REQUEST, Bytes::new()));
        };
        if recorded.checksum_sha256.is_none() {
            recorded.checksum_sha256 = collected
                .trailers()
                .and_then(|trailers| trailers.get("x-amz-checksum-sha256"))
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
        }
        let body = collected.to_bytes();
        let response = {
            let mut state = state.lock().expect("mock state");
            state.requests.push(recorded.clone());

            let response = match method {
                Method::PUT => {
                    let current_version = state.objects.get(&path).map(|object| object.version);
                    let precondition = if recorded.if_none_match.as_deref() == Some("*") {
                        current_version.is_none()
                    } else if let Some(if_match) = recorded.if_match.as_deref() {
                        current_version == etag_version(if_match)
                    } else {
                        false
                    };
                    if !precondition {
                        return Ok(error_response(
                            StatusCode::PRECONDITION_FAILED,
                            "PreconditionFailed",
                        ));
                    }
                    let expected_checksum = STANDARD.encode(Sha256::digest(&body));
                    if let Some(checksum) = recorded.checksum_sha256.as_deref()
                        && checksum != expected_checksum
                    {
                        return Ok(error_response(StatusCode::BAD_REQUEST, "InvalidDigest"));
                    }
                    let declared_len = recorded
                        .decoded_content_length
                        .as_ref()
                        .or(recorded.content_length.as_ref())
                        .and_then(|value| value.parse::<usize>().ok());
                    if declared_len != Some(body.len()) {
                        return Ok(error_response(StatusCode::BAD_REQUEST, "IncompleteBody"));
                    }
                    let version = current_version.map_or(1, |version| version + 1);
                    state.objects.insert(
                        path,
                        MockObject {
                            body: body.clone(),
                            version,
                        },
                    );
                    if state.hold_put_response {
                        None
                    } else {
                        Some(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("etag", format!("\"v{version}\""))
                                .header("x-amz-checksum-sha256", expected_checksum)
                                .body(Full::new(Bytes::new()))
                                .expect("PUT response"),
                        )
                    }
                }
                Method::GET => {
                    if state.no_such_bucket {
                        return Ok(error_response(StatusCode::NOT_FOUND, "NoSuchBucket"));
                    }

                    if state.deny_get {
                        return Ok(error_response(StatusCode::FORBIDDEN, "AccessDenied"));
                    }
                    if state.cold_get {
                        return Ok(error_response(StatusCode::FORBIDDEN, "InvalidObjectState"));
                    }
                    if state.unavailable_get {
                        return Ok(error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "InternalError",
                        ));
                    }
                    if path == format!("/{BUCKET}") || path == format!("/{BUCKET}/") {
                        return Ok(list_response(&state, &recorded.uri));
                    }
                    let Some(object) = state.objects.get(&path).cloned() else {
                        return Ok(error_response(StatusCode::NOT_FOUND, "NoSuchKey"));
                    };
                    let etag = format!("\"v{}\"", object.version);
                    if recorded.if_none_match.as_deref() == Some(etag.as_str()) {
                        return Ok(Response::builder()
                            .status(StatusCode::NOT_MODIFIED)
                            .header("etag", etag)
                            .body(Full::new(Bytes::new()))
                            .expect("304 response"));
                    }
                    if recorded.if_match.is_some_and(|value| value != etag) {
                        return Ok(error_response(
                            StatusCode::PRECONDITION_FAILED,
                            "PreconditionFailed",
                        ));
                    }
                    let checksum = STANDARD.encode(Sha256::digest(&object.body));
                    let mut status = StatusCode::OK;
                    let mut content_range = state.content_range_on_get.then(|| {
                        format!("bytes 0-{}/{}", object.body.len() - 1, object.body.len())
                    });
                    let mut body = object.body.clone();
                    if recorded.range.is_some() && !state.ignore_range {
                        let Some((start, end)) = recorded.range.as_deref().and_then(parse_range)
                        else {
                            return Ok(error_response(StatusCode::BAD_REQUEST, "InvalidRange"));
                        };
                        if end >= object.body.len() {
                            return Ok(error_response(
                                StatusCode::RANGE_NOT_SATISFIABLE,
                                "InvalidRange",
                            ));
                        }
                        body = object.body.slice(start..=end);
                        status = StatusCode::PARTIAL_CONTENT;
                        content_range = Some(format!("bytes {start}-{end}/{}", object.body.len()));
                    }
                    if state.short_body {
                        body = body.slice(..body.len() / 2);
                    }
                    let mut response = Response::builder().status(status).header("etag", etag);
                    if recorded.range.is_none() || state.ignore_range {
                        response = response.header("x-amz-checksum-sha256", checksum);
                    }
                    if let Some(content_range) = content_range {
                        response = response.header("content-range", content_range);
                    }
                    if !state.short_body {
                        response = response.header("content-length", body.len());
                    }
                    Some(response.body(Full::new(body)).expect("GET response"))
                }
                _ => Some(response(StatusCode::METHOD_NOT_ALLOWED, Bytes::new())),
            };
            drop(state);
            response
        };
        match response {
            Some(response) => Ok(response),
            None => std::future::pending().await,
        }
    }

    fn etag_version(etag: &str) -> Option<u64> {
        etag.trim_matches('"').strip_prefix('v')?.parse().ok()
    }

    fn list_response(state: &MockState, uri: &str) -> Response<Full<Bytes>> {
        let next_page = uri.contains("continuation-token=next-page");
        let mut xml = String::from(
            "<?xml version=\"1.0\"?><ListBucketResult><Name>kronika-transport-test</Name>",
        );
        if next_page {
            xml.push_str("<IsTruncated>false</IsTruncated>");
        } else {
            for (key, object) in &state.objects {
                let key = key.strip_prefix(&format!("/{BUCKET}/")).unwrap_or(key);
                write!(
                    xml,
                    "<Contents><Key>{key}</Key><Size>{}</Size><ETag>\"v{}\"</ETag></Contents>",
                    object.body.len(),
                    object.version
                )
                .expect("LIST XML");
            }
            xml.push_str(
                "<IsTruncated>true</IsTruncated><NextContinuationToken>next-page</NextContinuationToken>",
            );
        }
        xml.push_str("</ListBucketResult>");
        Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/xml")
            .body(Full::new(Bytes::from(xml)))
            .expect("LIST response")
    }

    fn response(status: StatusCode, body: Bytes) -> Response<Full<Bytes>> {
        Response::builder()
            .status(status)
            .body(Full::new(body))
            .expect("mock response")
    }

    fn error_response(status: StatusCode, code: &str) -> Response<Full<Bytes>> {
        response(
            status,
            Bytes::from(format!(
                "<?xml version=\"1.0\"?><Error><Code>{code}</Code><Message>mock</Message></Error>"
            )),
        )
    }

    fn local_file(contents: &[u8]) -> (TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join("segment.zms");
        fs::write(&path, contents).expect("local segment");
        (directory, path)
    }

    async fn exercise_contract(transport: &S3Transport, prefix: &str) -> String {
        assert_eq!(CONTENT.len(), CONFLICT.len());
        let (_original_dir, original) = local_file(CONTENT);
        let (_conflict_dir, conflicting) = local_file(CONFLICT);
        let key = format!("{prefix}/segment.zms");

        let created = transport
            .create_only(&key, File::open(&original).expect("open original"))
            .await
            .expect("first create");
        assert_eq!(created, CreateOutcome::Created);
        let repeated = transport
            .create_only(&key, File::open(&original).expect("reopen original"))
            .await
            .expect("idempotent repeat");
        assert_eq!(repeated, CreateOutcome::VerifiedExisting);
        assert!(matches!(
            transport
                .create_only(&key, File::open(&conflicting).expect("open conflict"))
                .await,
            Err(UploadError::Conflict)
        ));
        transport
            .verify_existing(&key, CONTENT.len() as u64, Sha256::digest(CONTENT).into())
            .await
            .expect("conflict must not overwrite the original bytes");
        key
    }

    async fn exercise_transport_contract(transport: &S3Transport, prefix: &str, key: &str) {
        let GetOutcome::Object(read) = transport
            .get_object(key, CONTENT.len(), None)
            .await
            .expect("bounded GET")
        else {
            panic!("unconditional GET returned NotModified");
        };
        assert_eq!(read.bytes, CONTENT);
        let version = read.version;
        assert_eq!(
            transport
                .get_object(key, CONTENT.len(), Some(&version))
                .await
                .expect("conditional GET"),
            GetOutcome::NotModified
        );
        assert_eq!(
            transport.get_object(key, CONTENT.len() - 1, None).await,
            Err(TransportError::SizeLimit)
        );

        let range = transport
            .get_range(key, CONTENT.len() as u64, 2..7, &version)
            .await
            .expect("exact versioned range");
        assert_eq!(range.bytes, CONTENT[2..7]);
        assert_eq!(range.version, version);

        let mut downloaded = Vec::new();
        let download = transport
            .download(key, CONTENT.len() as u64, &mut downloaded)
            .await
            .expect("streaming download");
        assert_eq!(downloaded, CONTENT);
        assert_eq!(download.sha256, <[u8; 32]>::from(Sha256::digest(CONTENT)));

        let head_key = format!("{prefix}/head.json.zst");
        let head_version = transport
            .write_index(&head_key, CONTENT.to_vec(), None)
            .await
            .expect("create head");
        assert_eq!(
            transport
                .write_index(&head_key, CONTENT.to_vec(), None)
                .await,
            Err(TransportError::PreconditionFailed)
        );
        let replaced_version = transport
            .write_index(&head_key, CONFLICT.to_vec(), Some(&head_version))
            .await
            .expect("CAS head");
        assert_ne!(head_version, replaced_version);
        assert_eq!(
            transport
                .write_index(&head_key, CONFLICT.to_vec(), Some(&head_version))
                .await,
            Err(TransportError::PreconditionFailed)
        );
        assert_eq!(
            transport
                .get_range(&head_key, CONFLICT.len() as u64, 2..7, &head_version)
                .await,
            Err(TransportError::PreconditionFailed)
        );
        let GetOutcome::Object(replaced) = transport
            .get_object(&head_key, CONTENT.len(), None)
            .await
            .expect("read replaced head")
        else {
            panic!("unconditional GET returned NotModified");
        };
        assert_eq!(replaced.bytes, CONFLICT);
        assert_eq!(replaced.version, replaced_version);

        let listed = transport.list_page(prefix, None).await.expect("LIST page");
        assert!(
            listed
                .entries
                .iter()
                .any(|entry| entry.key.trim_start_matches('/') == key)
        );
        if let Some(token) = listed.next_token {
            let next = transport
                .list_page(prefix, Some(&token))
                .await
                .expect("second LIST page");
            assert!(next.entries.is_empty());
            assert_eq!(next.next_token, None);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_sdk_read_range_stream_write_and_list_contract() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2));
        let key = exercise_contract(&transport, "contract").await;
        exercise_transport_contract(&transport, "contract", &key).await;

        let requests = server.requests();
        assert!(
            requests
                .iter()
                .any(|request| request.range.as_deref() == Some("bytes=2-6"))
        );
        assert!(
            requests
                .iter()
                .any(|request| request.uri.contains("continuation-token=next-page"))
        );
    }

    #[tokio::test]
    async fn real_sdk_classifies_get_failures_without_sdk_details() {
        let server = MockServer::start().await;
        let key = "contract/segment.zms";
        server.insert("/kronika-transport-test/contract/segment.zms", CONTENT);
        let transport = server.transport(Duration::from_secs(2));

        server.state.lock().expect("mock state").deny_get = true;
        assert_eq!(
            transport.get_object(key, 100, None).await,
            Err(TransportError::AccessDenied)
        );
        server.state.lock().expect("mock state").deny_get = false;
        server.state.lock().expect("mock state").cold_get = true;
        assert_eq!(
            transport.get_object(key, 100, None).await,
            Err(TransportError::Cold)
        );
        server.state.lock().expect("mock state").cold_get = false;
        server.state.lock().expect("mock state").unavailable_get = true;
        assert_eq!(
            transport.get_object(key, 100, None).await,
            Err(TransportError::Unavailable)
        );
        server.state.lock().expect("mock state").unavailable_get = false;
        server.state.lock().expect("mock state").no_such_bucket = true;
        assert_eq!(
            transport.get_object(key, 100, None).await,
            Err(TransportError::Unavailable)
        );
        server.state.lock().expect("mock state").no_such_bucket = false;
        assert_eq!(
            transport.get_object("missing", 100, None).await,
            Err(TransportError::NotFound)
        );
    }

    #[tokio::test]
    async fn real_sdk_rejects_short_body_and_full_response_to_range() {
        let server = MockServer::start().await;
        let key = "contract/segment.zms";
        server.insert("/kronika-transport-test/contract/segment.zms", CONTENT);
        let transport = server.transport(Duration::from_secs(2));
        server.state.lock().expect("mock state").short_body = true;
        assert_eq!(
            transport
                .download(key, CONTENT.len() as u64, &mut Vec::new())
                .await,
            Err(TransportError::UnexpectedLength)
        );

        server.state.lock().expect("mock state").short_body = false;
        server.state.lock().expect("mock state").ignore_range = true;
        assert_eq!(
            transport
                .get_range(
                    key,
                    CONTENT.len() as u64,
                    2..7,
                    &ObjectVersion("\"v1\"".to_owned())
                )
                .await,
            Err(TransportError::InvalidResponse)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_sdk_create_repeat_and_same_length_conflict() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2));
        exercise_contract(&transport, "contract").await;

        let requests = server.requests();
        let puts: Vec<_> = requests
            .iter()
            .filter(|request| request.method == Method::PUT)
            .collect();
        assert_eq!(puts.len(), 3, "the third PUT must remain conditional");
        assert!(
            puts.iter()
                .all(|request| request.if_none_match.as_deref() == Some("*"))
        );
        assert!(puts.iter().all(|request| {
            request
                .decoded_content_length
                .as_ref()
                .or(request.content_length.as_ref())
                .and_then(|value| value.parse::<usize>().ok())
                == Some(CONTENT.len())
        }));
        assert_eq!(server.put_count(), 3);
    }

    #[tokio::test]
    async fn unavailable_verification_is_not_success() {
        let server = MockServer::start().await;
        let key = "/kronika-transport-test/denied/segment.zms";
        server.insert(key, CONTENT);
        server.state.lock().expect("mock state").deny_get = true;
        let transport = server.transport(Duration::from_secs(2));
        let (_directory, original) = local_file(CONTENT);

        assert!(matches!(
            transport
                .create_only(
                    "denied/segment.zms",
                    File::open(&original).expect("open original")
                )
                .await,
            Err(UploadError::Unverified)
        ));
        assert_eq!(server.put_count(), 1, "no blind create retry is allowed");
    }

    #[tokio::test]
    async fn unknown_put_result_is_bounded_and_verified_on_the_next_attempt() {
        let server = MockServer::start().await;
        server.state.lock().expect("mock state").hold_put_response = true;
        let transport = server.transport(Duration::from_millis(100));
        let (_directory, original) = local_file(CONTENT);

        assert!(matches!(
            transport
                .create_only(
                    "timeout/segment.zms",
                    File::open(&original).expect("open original")
                )
                .await,
            Err(UploadError::Unverified)
        ));
        assert_eq!(server.put_count(), 1, "SDK create retries must be disabled");

        server.state.lock().expect("mock state").hold_put_response = false;
        let verified = transport
            .create_only(
                "timeout/segment.zms",
                File::open(&original).expect("reopen original"),
            )
            .await
            .expect("the committed object is verified by streaming GET");
        assert_eq!(verified, CreateOutcome::VerifiedExisting);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn open_descriptor_is_used_after_pathname_replacement() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2));
        let (_directory, original) = local_file(CONTENT);
        let opened = File::open(&original).expect("open original before rename");
        let renamed = original.with_file_name("renamed.zms");
        fs::rename(&original, renamed).expect("rename original pathname");
        fs::write(&original, CONFLICT).expect("replace original pathname");

        let created = transport
            .create_only("descriptor/segment.zms", opened)
            .await
            .expect("upload the pinned descriptor");
        assert_eq!(created, CreateOutcome::Created);
        transport
            .verify_existing(
                "descriptor/segment.zms",
                CONTENT.len() as u64,
                Sha256::digest(CONTENT).into(),
            )
            .await
            .expect("pathname replacement must not change uploaded bytes");
    }

    #[tokio::test]
    async fn content_range_on_get_is_not_full_object_evidence() {
        let server = MockServer::start().await;
        let key = "/kronika-transport-test/ranged/segment.zms";
        server.insert(key, CONTENT);
        server
            .state
            .lock()
            .expect("mock state")
            .content_range_on_get = true;
        let transport = server.transport(Duration::from_secs(2));

        assert!(matches!(
            transport
                .verify_existing(
                    "ranged/segment.zms",
                    CONTENT.len() as u64,
                    Sha256::digest(CONTENT).into(),
                )
                .await,
            Err(UploadError::Unverified)
        ));
    }

    async fn exercise_opt_in_contract(transport: S3Transport) {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let prefix = format!("kronika-transport-{}-{unique}", std::process::id());

        // Leave the objects in place for inspection.
        let key = exercise_contract(&transport, &prefix).await;
        exercise_transport_contract(&transport, &prefix, &key).await;
    }

    #[tokio::test]
    #[ignore = "explicit opt-in: set KRONIKA_S3_TEST_ENDPOINT and KRONIKA_S3_TEST_BUCKET"]
    async fn s3_contract_against_opt_in_endpoint() {
        let endpoint = env::var("KRONIKA_S3_TEST_ENDPOINT").expect("explicit S3 test endpoint");
        let bucket = env::var("KRONIKA_S3_TEST_BUCKET").expect("preallocated S3 test bucket");
        let region = env::var("KRONIKA_S3_TEST_REGION").unwrap_or_else(|_| "us-east-1".to_owned());
        let config = S3Config::new(region, Some(endpoint)).expect("S3 test configuration");
        let transport = S3Transport::connect(&config, bucket, Duration::from_secs(30)).await;
        exercise_opt_in_contract(transport).await;
    }

    #[tokio::test]
    #[ignore = "explicit opt-in: set KRONIKA_S3_TEST_BUCKET and KRONIKA_S3_TEST_REGION; uses AWS regional endpoints and standard credentials"]
    async fn s3_contract_against_opt_in_aws() {
        assert!(
            env::var_os("KRONIKA_S3_TEST_ENDPOINT").is_none(),
            "the native AWS test forbids a custom endpoint"
        );
        let bucket = env::var("KRONIKA_S3_TEST_BUCKET").expect("preallocated AWS S3 test bucket");
        let region = env::var("KRONIKA_S3_TEST_REGION").expect("explicit AWS S3 test region");
        let attempt_timeout = Duration::from_secs(30);
        let shared = aws_config::defaults(BehaviorVersion::latest())
            .region(Region::new(region.clone()))
            .retry_config(RetryConfig::standard().with_max_attempts(1))
            .timeout_config(timeout_config(attempt_timeout))
            .load()
            .await;
        let mut config_builder = aws_sdk_s3::config::Builder::from(&shared);
        config_builder.set_endpoint_url(None);
        let config = config_builder.build();

        // Presign with dummy credentials to check the URI offline.
        let endpoint_client = Client::from_conf(
            config
                .to_builder()
                .credentials_provider(Credentials::new(
                    "endpoint-check",
                    "endpoint-check",
                    None,
                    None,
                    "endpoint-check",
                ))
                .build(),
        );
        let request = endpoint_client
            .get_object()
            .bucket(&bucket)
            .key("kronika-endpoint-check")
            .presigned(
                aws_sdk_s3::presigning::PresigningConfig::expires_in(Duration::from_mins(1))
                    .expect("valid presigning duration"),
            )
            .await
            .expect("resolve native AWS endpoint");
        let expected =
            format!("https://{bucket}.s3.{region}.amazonaws.com/kronika-endpoint-check?");
        assert!(
            request.uri().starts_with(&expected),
            "native AWS endpoint must be regional, got {}",
            request.uri()
        );

        let transport = S3Transport {
            client: Client::from_conf(config),
            bucket,
            attempt_timeout,
        };
        exercise_opt_in_contract(transport).await;
    }
}
