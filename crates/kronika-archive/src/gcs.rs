//! Google Cloud Storage requests for archive objects and catalogs.

use std::{error::Error as _, fs::File, ops::Range, time::Duration};

use google_cloud_gax::{error::rpc::Code, retry_policy::NeverRetry};
use google_cloud_storage::{
    client::{Storage, StorageControl},
    model_ext::ReadRange,
};
use kronika_format::Crc32c;
use sha2::{Digest as _, Sha256};

use super::upload::{CreateOutcome, PreparedFile, UploadError, prepare_file};
use tokio::{io::AsyncWriteExt as _, sync::OnceCell};

use crate::transport::{
    DownloadedObject, ExactLength, GetOutcome, ListEntry, ListPage, ObjectVersion, TransportError,
    VersionedBytes, checked_range,
};
#[derive(Debug, Clone)]
pub(crate) struct GcsTransport {
    client: Storage,
    bucket: String,
    attempt_timeout: Duration,
    control: std::sync::Arc<OnceCell<StorageControl>>,
}

impl GcsTransport {
    pub(crate) async fn connect(
        bucket: impl Into<String>,
        attempt_timeout: Duration,
    ) -> Result<Self, UploadError> {
        // Use Application Default Credentials. Builder errors can expose authentication details.
        let client = Storage::builder()
            .with_connect_timeout(attempt_timeout)
            .with_read_timeout(attempt_timeout)
            .with_retry_policy(NeverRetry)
            .build()
            .await
            .map_err(|_error| UploadError::Unverified)?;
        Ok(Self::new(client, bucket, attempt_timeout))
    }

    fn new(client: Storage, bucket: impl Into<String>, attempt_timeout: Duration) -> Self {
        Self {
            client,
            bucket: format!("projects/_/buckets/{}", bucket.into()),
            attempt_timeout,
            control: std::sync::Arc::new(OnceCell::new()),
        }
    }

    pub(crate) async fn create_only(
        &self,
        key: &str,
        file: File,
    ) -> Result<CreateOutcome, UploadError> {
        let deadline = tokio::time::Instant::now() + self.attempt_timeout;
        let prepared = prepare_file(file, deadline, i64::MAX as u64).await?;
        Box::pin(tokio::time::timeout_at(
            deadline,
            self.put_and_verify(key, prepared),
        ))
        .await
        .map_err(|_error| UploadError::Unverified)?
    }

    pub(crate) async fn create_prepared(
        &self,
        key: &str,
        prepared: PreparedFile,
    ) -> Result<CreateOutcome, UploadError> {
        let deadline = tokio::time::Instant::now() + self.attempt_timeout;
        Box::pin(tokio::time::timeout_at(
            deadline,
            self.put_and_verify(key, prepared),
        ))
        .await
        .map_err(|_error| UploadError::Unverified)?
    }

    async fn put_and_verify(
        &self,
        key: &str,
        prepared: PreparedFile,
    ) -> Result<CreateOutcome, UploadError> {
        let PreparedFile {
            file,
            len,
            sha256,
            crc32c,
        } = prepared;
        let expected_len = i64::try_from(len).map_err(|_error| UploadError::Unverified)?;
        let result = Box::pin(
            self.client
                .write_object(&self.bucket, key, tokio::fs::File::from_std(file))
                .set_if_generation_match(0_i64)
                .with_known_crc32c(crc32c)
                .send_unbuffered(),
        )
        .await;
        match result {
            Ok(object)
                if object.size == expected_len
                    && object
                        .checksums
                        .as_ref()
                        .and_then(|checksums| checksums.crc32c)
                        == Some(crc32c) =>
            {
                Ok(CreateOutcome::Created)
            }
            Ok(_) => {
                // Read back the object if the response did not confirm both size and CRC32C.
                self.verify_existing(key, len, sha256).await?;
                Ok(CreateOutcome::Created)
            }
            Err(_) => {
                // A 412 or lost response can mean the bytes are already stored.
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
        let mut response = self
            .client
            .read_object(&self.bucket, key)
            .compute_crc32c(false)
            .send()
            .await
            .map_err(|_error| UploadError::Unverified)?;

        let object = response.object();
        if object.generation <= 0 {
            return Err(UploadError::Unverified);
        }
        // The SDK requires x-goog-generation and pins it when resuming a read.
        // x-goog-stored-content-length describes the full object, not a range.
        let remote_len = u64::try_from(object.size).map_err(|_error| UploadError::Unverified)?;
        // SDK 1.23.0 reports zero when x-goog-stored-content-length is absent.
        if expected_len > 0 && remote_len == 0 {
            return Err(UploadError::Unverified);
        }
        if remote_len != expected_len {
            return Err(UploadError::Conflict);
        }
        let mut hasher = Sha256::new();
        let mut actual_len = 0_u64;
        while let Some(chunk) = response
            .next()
            .await
            .transpose()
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
            let mut request = self
                .client
                .read_object(&self.bucket, key)
                .compute_crc32c(false);
            if let Some(version) = if_none_match {
                request = request.set_if_generation_not_match(generation(version)?);
            }
            let mut response = match request.send().await {
                Ok(response) => response,
                Err(error) if classify_gcs_error(&error) == TransportError::NotModified => {
                    return Ok(GetOutcome::NotModified);
                }
                Err(error) => return Err(classify_gcs_error(&error)),
            };
            let object = response.object();
            let version = generation_version(object.generation)?;
            let limit = u64::try_from(max_bytes).map_err(|_error| TransportError::SizeLimit)?;
            let stored_len =
                u64::try_from(object.size).map_err(|_error| TransportError::InvalidResponse)?;
            if stored_len > limit {
                return Err(TransportError::SizeLimit);
            }
            let mut length = ExactLength::new(stored_len);
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .next()
                .await
                .transpose()
                .map_err(|error| classify_body_error(&error))?
            {
                length.add(chunk.len())?;
                bytes.extend_from_slice(&chunk);
            }
            length.finish()?;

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
        tokio::time::timeout(
            self.attempt_timeout,
            get_range_with_client(
                &self.client,
                &self.bucket,
                key,
                object_len,
                range,
                expected_version,
            ),
        )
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
            let mut response = self
                .client
                .read_object(&self.bucket, key)
                .compute_crc32c(false)
                .send()
                .await
                .map_err(|error| classify_gcs_error(&error))?;
            let object = response.object();
            let version = generation_version(object.generation)?;
            let stored_len =
                u64::try_from(object.size).map_err(|_error| TransportError::InvalidResponse)?;
            match stored_len.cmp(&expected_len) {
                std::cmp::Ordering::Greater => return Err(TransportError::SizeLimit),
                std::cmp::Ordering::Less => return Err(TransportError::UnexpectedLength),
                std::cmp::Ordering::Equal => {}
            }
            let mut length = ExactLength::new(expected_len);
            let mut hasher = Sha256::new();
            while let Some(chunk) = response
                .next()
                .await
                .transpose()
                .map_err(|error| classify_body_error(&error))?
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
            let expected_generation = match expected_version {
                Some(version) => generation(version)?,
                None => 0,
            };
            let mut crc32c = Crc32c::new();
            crc32c.update(&bytes);
            let crc32c = crc32c.finalize();
            let expected_len =
                i64::try_from(bytes.len()).map_err(|_error| TransportError::SizeLimit)?;
            let object = Box::pin(
                self.client
                    .write_object(&self.bucket, key, bytes::Bytes::from(bytes))
                    .set_if_generation_match(expected_generation)
                    .with_known_crc32c(crc32c)
                    .send_unbuffered(),
            )
            .await
            .map_err(|error| classify_gcs_error(&error))?;
            if object.size != expected_len {
                return Err(TransportError::InvalidResponse);
            }
            generation_version(object.generation)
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
            let control = self.control().await?;
            let mut request = control
                .list_objects()
                .set_parent(&self.bucket)
                .set_prefix(format!("{source_prefix}/"));
            if let Some(token) = continuation {
                request = request.set_page_token(token);
            }
            let output = request
                .send()
                .await
                .map_err(|error| classify_gcs_error(&error))?;
            let mut entries = Vec::with_capacity(output.objects.len());
            for object in output.objects {
                let size =
                    u64::try_from(object.size).map_err(|_error| TransportError::InvalidResponse)?;
                entries.push(ListEntry {
                    key: object.name,
                    size,
                    version: generation_version(object.generation)?,
                });
            }
            Ok(ListPage {
                entries,
                next_token: (!output.next_page_token.is_empty()).then_some(output.next_page_token),
            })
        })
        .await
        .map_err(|_error| TransportError::Unavailable)?
    }

    async fn control(&self) -> Result<&StorageControl, TransportError> {
        self.control
            .get_or_try_init(|| async {
                StorageControl::builder()
                    .with_attempt_timeout(self.attempt_timeout)
                    .with_retry_policy(NeverRetry)
                    .build()
                    .await
                    .map_err(|_error| TransportError::Unavailable)
            })
            .await
    }
}
async fn get_range_with_client<S>(
    client: &Storage<S>,
    bucket: &str,
    key: &str,
    object_len: u64,
    range: Range<u64>,
    expected_version: &ObjectVersion,
) -> Result<VersionedBytes, TransportError>
where
    S: google_cloud_storage::stub::Storage,
{
    let range_len = checked_range(range.clone(), object_len)?;
    let expected_generation = generation(expected_version)?;
    let (descriptor, mut response) = client
        .open_object(bucket, key)
        .set_if_generation_match(expected_generation)
        .compute_crc32c(false)
        .send_and_read(ReadRange::segment(range.start, range_len))
        .await
        .map_err(|error| classify_gcs_error(&error))?;
    let object = descriptor.object();
    if object.generation != expected_generation
        || u64::try_from(object.size).ok() != Some(object_len)
    {
        return Err(TransportError::InvalidResponse);
    }
    let version = generation_version(object.generation)?;
    let mut length = ExactLength::new(range_len);
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .next()
        .await
        .transpose()
        .map_err(|error| classify_body_error(&error))?
    {
        length.add(chunk.len())?;
        bytes.extend_from_slice(&chunk);
    }
    length.finish()?;
    Ok(VersionedBytes { bytes, version })
}

fn generation(version: &ObjectVersion) -> Result<i64, TransportError> {
    version
        .as_str()
        .parse::<i64>()
        .ok()
        .filter(|generation| *generation > 0)
        .ok_or(TransportError::InvalidVersion)
}

fn generation_version(value: i64) -> Result<ObjectVersion, TransportError> {
    if value <= 0 {
        return Err(TransportError::InvalidResponse);
    }
    Ok(ObjectVersion(value.to_string()))
}

fn classify_gcs_error(error: &google_cloud_storage::Error) -> TransportError {
    if has_cold_reason(error) {
        return TransportError::Cold;
    }
    match error.http_status_code() {
        Some(304) => return TransportError::NotModified,
        Some(404) => return TransportError::NotFound,
        Some(403) => return TransportError::AccessDenied,
        Some(412) => return TransportError::PreconditionFailed,
        _ => {}
    }
    match error.status().map(|status| status.code) {
        Some(Code::NotFound) => TransportError::NotFound,
        Some(Code::PermissionDenied) => TransportError::AccessDenied,
        Some(Code::FailedPrecondition) => TransportError::PreconditionFailed,
        _ => TransportError::Unavailable,
    }
}

fn classify_body_error(error: &google_cloud_storage::Error) -> TransportError {
    let mut source = error.source();
    while let Some(error) = source {
        if let Some(read) = error.downcast_ref::<google_cloud_storage::error::ReadError>() {
            return match read {
                google_cloud_storage::error::ReadError::ShortRead(_) => {
                    TransportError::UnexpectedLength
                }
                google_cloud_storage::error::ReadError::LongRead { .. } => {
                    TransportError::SizeLimit
                }
                _ => TransportError::InvalidResponse,
            };
        }
        source = error.source();
    }
    classify_gcs_error(error)
}

fn has_cold_reason(error: &google_cloud_storage::Error) -> bool {
    if error.status().is_some_and(|status| {
        status.details.iter().any(|detail| {
            matches!(
                detail,
                google_cloud_gax::error::rpc::StatusDetails::ErrorInfo(info)
                    if info.reason.eq_ignore_ascii_case("InvalidObjectState")
            )
        })
    }) {
        return true;
    }
    let Some(payload) = error.http_payload() else {
        return false;
    };
    let Ok(payload) = serde_json::from_slice::<serde_json::Value>(payload) else {
        return false;
    };
    payload
        .pointer("/error/errors")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|errors| {
            errors.iter().any(|error| {
                error
                    .get("reason")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|reason| reason.eq_ignore_ascii_case("InvalidObjectState"))
            })
        })
}

#[cfg(test)]
mod tests {
    use std::{
        convert::Infallible,
        env,
        io::Write as _,
        sync::{Arc, Mutex},
        time::{SystemTime, UNIX_EPOCH},
    };

    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use bytes::Bytes;
    use google_cloud_auth::credentials::anonymous::Builder as Anonymous;
    use http_body_util::{BodyExt as _, Full};
    use hyper::{
        Method, Request, Response, StatusCode, body::Incoming, server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use serde_json::json;

    use super::*;
    use crate::test_support::parse_range;

    const CONTENT: &[u8] = b"same-length-A";
    const CONFLICT: &[u8] = b"same-length-B";
    const BUCKET: &str = "kronika-transport-test";

    #[derive(Debug, Default)]
    struct ListControl {
        requests: Mutex<Vec<google_cloud_storage::model::ListObjectsRequest>>,
    }

    impl google_cloud_storage::stub::StorageControl for ListControl {
        fn list_objects(
            &self,
            request: google_cloud_storage::model::ListObjectsRequest,
            _options: google_cloud_gax::options::RequestOptions,
        ) -> impl Future<
            Output = google_cloud_storage::Result<
                google_cloud_gax::response::Response<
                    google_cloud_storage::model::ListObjectsResponse,
                >,
            >,
        > + Send {
            self.requests
                .lock()
                .expect("LIST requests")
                .push(request.clone());
            let first_page = request.page_token.is_empty();
            let objects = if first_page {
                vec![
                    google_cloud_storage::model::Object::new()
                        .set_name("contract/2024/02/28/1709164800000000.zms")
                        .set_generation(7)
                        .set_size(i64::try_from(CONTENT.len()).expect("test content length")),
                ]
            } else {
                Vec::new()
            };
            let response = google_cloud_storage::model::ListObjectsResponse::new()
                .set_objects(objects)
                .set_next_page_token(if first_page { "next-page" } else { "" });
            std::future::ready(Ok(google_cloud_gax::response::Response::from(response)))
        }
    }

    #[derive(Debug)]
    struct RangeStorage {
        requests: Mutex<Vec<google_cloud_storage::model_ext::OpenObjectRequest>>,
        object: google_cloud_storage::model::Object,
        body: Bytes,
    }

    impl RangeStorage {
        fn new(generation: i64, size: i64, body: &[u8]) -> Self {
            Self {
                requests: Mutex::new(Vec::new()),
                object: google_cloud_storage::model::Object::new()
                    .set_generation(generation)
                    .set_size(size),
                body: Bytes::copy_from_slice(body),
            }
        }
    }

    impl google_cloud_storage::stub::Storage for RangeStorage {
        fn open_object(
            &self,
            request: google_cloud_storage::model_ext::OpenObjectRequest,
            _options: google_cloud_storage::request_options::RequestOptions,
        ) -> impl Future<
            Output = google_cloud_storage::Result<(
                google_cloud_storage::object_descriptor::ObjectDescriptor,
                Vec<google_cloud_storage::read_object::ReadObjectResponse>,
            )>,
        > + Send {
            self.requests
                .lock()
                .expect("range requests")
                .push(request.clone());
            let matches = request.if_generation_match == Some(self.object.generation);
            let object = self.object.clone();
            let body = self.body.clone();
            async move {
                if !matches {
                    return Err(google_cloud_storage::Error::http(
                        412,
                        google_cloud_storage::http::HeaderMap::new(),
                        Bytes::new(),
                    ));
                }
                let descriptor = google_cloud_storage::object_descriptor::ObjectDescriptor::new(
                    StubDescriptor(object.clone()),
                );
                let mut highlights = google_cloud_storage::model_ext::ObjectHighlights::default();
                highlights.generation = object.generation;
                highlights.size = object.size;
                let response = google_cloud_storage::read_object::ReadObjectResponse::from_source(
                    highlights, body,
                );
                Ok((descriptor, vec![response]))
            }
        }
    }

    #[derive(Debug)]
    struct StubDescriptor(google_cloud_storage::model::Object);

    impl google_cloud_storage::stub::ObjectDescriptor for StubDescriptor {
        fn object(&self) -> google_cloud_storage::model::Object {
            self.0.clone()
        }

        fn read_range(
            &self,
            _range: ReadRange,
        ) -> impl Future<Output = google_cloud_storage::read_object::ReadObjectResponse> + Send
        {
            std::future::ready(
                google_cloud_storage::read_object::ReadObjectResponse::from_source(
                    google_cloud_storage::model_ext::ObjectHighlights::default(),
                    Bytes::new(),
                ),
            )
        }

        fn headers(&self) -> google_cloud_storage::http::HeaderMap {
            google_cloud_storage::http::HeaderMap::new()
        }
    }

    #[tokio::test]
    async fn storage_control_list_is_lazy_and_returns_one_page() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2)).await;
        assert!(transport.control.get().is_none());
        let stub = Arc::new(ListControl::default());
        transport
            .control
            .set(StorageControl::from_stub::<ListControl>(Arc::clone(&stub)))
            .expect("inject StorageControl stub");

        let page = transport
            .list_page("contract", None)
            .await
            .expect("LIST page");
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].size, CONTENT.len() as u64);
        assert_eq!(page.entries[0].version.as_str(), "7");
        assert_eq!(page.next_token.as_deref(), Some("next-page"));
        let next = transport
            .list_page("contract", Some("next-page"))
            .await
            .expect("second LIST page");
        assert!(next.entries.is_empty());
        assert_eq!(next.next_token, None);
        let requests = stub.requests.lock().expect("LIST requests").clone();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].parent, format!("projects/_/buckets/{BUCKET}"));
        assert_eq!(requests[0].prefix, "contract/");
        assert_eq!(requests[1].page_token, "next-page");
    }

    #[tokio::test]
    async fn bidi_range_checks_generation_length_and_short_reads() {
        let storage = Arc::new(RangeStorage::new(
            7,
            i64::try_from(CONTENT.len()).expect("test content length"),
            &CONTENT[2..7],
        ));
        let client = Storage::<RangeStorage>::from_stub(Arc::clone(&storage));
        let version = ObjectVersion("7".to_owned());
        let range = get_range_with_client(
            &client,
            "projects/_/buckets/test",
            "contract/segment.zms",
            CONTENT.len() as u64,
            2..7,
            &version,
        )
        .await
        .expect("exact bidi range");
        assert_eq!(range.bytes, CONTENT[2..7]);
        assert_eq!(range.version, version);
        let requests = storage.requests.lock().expect("range requests").clone();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].if_generation_match, Some(7));
        assert_eq!(requests[0].ranges, vec![ReadRange::segment(2, 5)]);

        assert_eq!(
            get_range_with_client(
                &client,
                "projects/_/buckets/test",
                "contract/segment.zms",
                CONTENT.len() as u64,
                2..7,
                &ObjectVersion("8".to_owned())
            )
            .await,
            Err(TransportError::PreconditionFailed)
        );

        let short = Storage::from_stub(RangeStorage::new(
            7,
            i64::try_from(CONTENT.len()).expect("test content length"),
            &CONTENT[2..5],
        ));
        assert_eq!(
            get_range_with_client(
                &short,
                "projects/_/buckets/test",
                "contract/segment.zms",
                CONTENT.len() as u64,
                2..7,
                &version
            )
            .await,
            Err(TransportError::UnexpectedLength)
        );
    }

    #[derive(Debug, Clone)]
    struct RecordedRequest {
        method: Method,
        uri: String,
        body: Bytes,
        range: Option<String>,
    }

    #[derive(Default)]
    #[allow(
        clippy::struct_excessive_bools,
        reason = "independent HTTP response switches"
    )]
    struct MockState {
        object: Option<Bytes>,
        generation: i64,
        index_object: Option<Bytes>,
        index_generation: i64,
        requests: Vec<RecordedRequest>,
        deny_get: bool,
        cold_get: bool,
        unavailable_get: bool,
        short_body: bool,
        omit_upload_checksum: bool,
        upload_delay: Option<Duration>,
        reported_full_size: Option<u64>,
        omit_stored_content_length: bool,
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
                .expect("bind mock GCS");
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

        async fn transport(&self, attempt_timeout: Duration) -> GcsTransport {
            let client = Storage::builder()
                .with_endpoint(&self.endpoint)
                .with_credentials(Anonymous::new().build())
                .with_connect_timeout(attempt_timeout)
                .with_read_timeout(attempt_timeout)
                .with_retry_policy(NeverRetry)
                .build()
                .await
                .expect("loopback GCS client");
            GcsTransport::new(client, BUCKET, attempt_timeout)
        }

        fn requests(&self) -> Vec<RecordedRequest> {
            self.state.lock().expect("mock state").requests.clone()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.accept_task.abort();
        }
    }

    #[allow(
        clippy::too_many_lines,
        clippy::if_not_else,
        reason = "keep the real SDK HTTP exchange in one mock"
    )]
    async fn handle_request(
        state: Arc<Mutex<MockState>>,
        request: Request<Incoming>,
    ) -> Result<Response<Full<Bytes>>, Infallible> {
        let method = request.method().clone();
        let uri = request.uri().to_string();
        let range = request
            .headers()
            .get("range")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = match request.into_body().collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return Ok(response(StatusCode::BAD_REQUEST, Bytes::new())),
        };
        let (response, upload_delay) = {
            let mut state = state.lock().expect("mock state");
            let recorded = RecordedRequest {
                method: method.clone(),
                uri,
                body: body.clone(),
                range,
            };
            state.requests.push(recorded.clone());
            let response = match method {
                Method::POST => {
                    let expected = recorded
                        .uri
                        .split("ifGenerationMatch=")
                        .nth(1)
                        .and_then(|value| value.split('&').next())
                        .and_then(|value| value.parse::<i64>().ok());
                    let is_index = recorded.uri.contains("head.json.zst");
                    let current = if is_index {
                        &state.index_object
                    } else {
                        &state.object
                    };
                    let current_generation = if is_index {
                        state.index_generation
                    } else {
                        state.generation
                    };
                    let precondition = match expected {
                        Some(0) => current.is_none(),
                        Some(generation) => current.is_some() && current_generation == generation,
                        None => false,
                    };
                    if !precondition {
                        response(
                            StatusCode::PRECONDITION_FAILED,
                            Bytes::from_static(br#"{"error":{"code":412}}"#),
                        )
                    } else {
                        let object = if body
                            .windows(CONFLICT.len())
                            .any(|window| window == CONFLICT)
                        {
                            Bytes::from_static(CONFLICT)
                        } else {
                            Bytes::from_static(CONTENT)
                        };
                        let generation = current_generation + 1;
                        if is_index {
                            state.index_generation = generation;
                            state.index_object = Some(object.clone());
                        } else {
                            state.generation = generation;
                            state.object = Some(object.clone());
                        }
                        let mut resource = json!({
                            "bucket": format!("projects/_/buckets/{BUCKET}"),
                            "name": "contract/segment.zms",
                            "generation": generation.to_string(),
                            "size": object.len().to_string(),
                        });
                        if !state.omit_upload_checksum {
                            resource["crc32c"] = json!(encoded_crc32c(&object));
                        }
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(resource.to_string())))
                            .expect("upload response")
                    }
                }
                Method::GET if state.deny_get => response(
                    StatusCode::FORBIDDEN,
                    Bytes::from_static(br#"{"error":{"code":403}}"#),
                ),
                Method::GET if state.cold_get => response(
                    StatusCode::BAD_REQUEST,
                    Bytes::from_static(
                        br#"{"error":{"code":400,"errors":[{"reason":"invalidObjectState"}]}}"#,
                    ),
                ),
                Method::GET if state.unavailable_get => response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Bytes::from_static(br#"{"error":{"code":500}}"#),
                ),
                Method::GET => {
                    let is_index = recorded.uri.contains("head.json.zst");
                    let object = if is_index {
                        state.index_object.clone()
                    } else if recorded.uri.contains("segment.zms") {
                        state.object.clone()
                    } else {
                        None
                    };
                    let generation = if is_index {
                        state.index_generation
                    } else {
                        state.generation
                    };
                    let Some(object) = object else {
                        return Ok(response(StatusCode::NOT_FOUND, Bytes::new()));
                    };
                    if recorded
                        .uri
                        .contains(&format!("ifGenerationNotMatch={generation}"))
                    {
                        return Ok(response(StatusCode::NOT_MODIFIED, Bytes::new()));
                    }
                    let mut body = object.clone();
                    let mut status = StatusCode::OK;
                    let content_range = if let Some(range) =
                        recorded.range.as_deref().and_then(parse_range)
                    {
                        if range.1 >= object.len() {
                            return Ok(response(StatusCode::RANGE_NOT_SATISFIABLE, Bytes::new()));
                        }
                        body = object.slice(range.0..=range.1);
                        status = StatusCode::PARTIAL_CONTENT;
                        Some(format!("bytes {}-{}/{}", range.0, range.1, object.len()))
                    } else {
                        None
                    };
                    if state.short_body {
                        body = body.slice(..body.len() / 2);
                    }
                    let mut response = Response::builder()
                        .status(status)
                        .header("x-goog-generation", generation.to_string());
                    if !state.short_body {
                        response = response.header("content-length", body.len());
                    }
                    if let Some(content_range) = content_range {
                        response = response.header("content-range", content_range);
                    }
                    if !state.omit_stored_content_length {
                        response = response.header(
                            "x-goog-stored-content-length",
                            state.reported_full_size.unwrap_or(object.len() as u64),
                        );
                    }
                    response
                        .header("x-goog-hash", format!("crc32c={}", encoded_crc32c(&object)))
                        .header(
                            "x-goog-meta-kronika-sha256",
                            "user-metadata-is-not-evidence",
                        )
                        .body(Full::new(body))
                        .expect("GET response")
                }
                _ => response(StatusCode::METHOD_NOT_ALLOWED, Bytes::new()),
            };
            let upload_delay = if method == Method::POST {
                state.upload_delay
            } else {
                None
            };
            (response, upload_delay)
        };
        if let Some(delay) = upload_delay {
            tokio::time::sleep(delay).await;
        }
        Ok(response)
    }

    fn response(status: StatusCode, body: Bytes) -> Response<Full<Bytes>> {
        Response::builder()
            .status(status)
            .body(Full::new(body))
            .expect("mock response")
    }

    fn encoded_crc32c(bytes: &[u8]) -> String {
        STANDARD.encode(kronika_format::crc32c(bytes).to_be_bytes())
    }

    fn local_file(contents: &[u8]) -> File {
        let mut file = tempfile::tempfile().expect("temporary file");
        file.write_all(contents).expect("local segment");
        file
    }

    async fn exercise_contract(transport: &GcsTransport, prefix: &str) {
        assert_eq!(CONTENT.len(), CONFLICT.len());
        let key = format!("{prefix}/segment.zms");
        let created = transport
            .create_only(&key, local_file(CONTENT))
            .await
            .expect("first create");
        assert_eq!(created, CreateOutcome::Created);
        let repeated = transport
            .create_only(&key, local_file(CONTENT))
            .await
            .expect("idempotent repeat");
        assert_eq!(repeated, CreateOutcome::VerifiedExisting);
        assert!(matches!(
            transport.create_only(&key, local_file(CONFLICT)).await,
            Err(UploadError::Conflict)
        ));
        transport
            .verify_existing(&key, CONTENT.len() as u64, Sha256::digest(CONTENT).into())
            .await
            .expect("conflict must not overwrite the original bytes");
    }

    async fn exercise_http_transport_contract(
        transport: &GcsTransport,
        prefix: &str,
        key: &str,
    ) -> ObjectVersion {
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
        assert_eq!(
            transport
                .write_index(
                    &head_key,
                    CONFLICT.to_vec(),
                    Some(&ObjectVersion("0".to_owned()))
                )
                .await,
            Err(TransportError::InvalidVersion)
        );
        let stale = ObjectVersion(head_version.as_str().to_owned());
        let replaced_version = transport
            .write_index(&head_key, CONFLICT.to_vec(), Some(&head_version))
            .await
            .expect("CAS head");
        assert_eq!(
            transport
                .write_index(&head_key, CONTENT.to_vec(), Some(&stale))
                .await,
            Err(TransportError::PreconditionFailed)
        );
        assert_ne!(head_version, replaced_version);
        let GetOutcome::Object(replaced) = transport
            .get_object(&head_key, CONTENT.len(), None)
            .await
            .expect("read replaced head")
        else {
            panic!("unconditional GET returned NotModified");
        };
        assert_eq!(replaced.bytes, CONFLICT);
        assert_eq!(replaced.version, replaced_version);
        version
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_sdk_bounded_conditional_download_and_write_contract() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2)).await;
        let key = "contract/segment.zms";
        exercise_contract(&transport, "contract").await;
        exercise_http_transport_contract(&transport, "contract", key).await;
    }

    #[tokio::test]
    async fn real_sdk_classifies_get_failures_without_sdk_details() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2)).await;
        exercise_contract(&transport, "contract").await;

        server.state.lock().expect("mock state").deny_get = true;
        assert_eq!(
            transport
                .get_object("contract/segment.zms", 100, None)
                .await,
            Err(TransportError::AccessDenied)
        );
        server.state.lock().expect("mock state").deny_get = false;
        server.state.lock().expect("mock state").cold_get = true;
        assert_eq!(
            transport
                .get_object("contract/segment.zms", 100, None)
                .await,
            Err(TransportError::Cold)
        );
        server.state.lock().expect("mock state").cold_get = false;
        server.state.lock().expect("mock state").unavailable_get = true;
        assert_eq!(
            transport
                .get_object("contract/segment.zms", 100, None)
                .await,
            Err(TransportError::Unavailable)
        );
        server.state.lock().expect("mock state").unavailable_get = false;
        assert_eq!(
            transport.get_object("missing", 100, None).await,
            Err(TransportError::NotFound)
        );
    }

    #[tokio::test]
    async fn real_sdk_rejects_short_body() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2)).await;
        exercise_contract(&transport, "contract").await;
        server.state.lock().expect("mock state").short_body = true;
        assert_eq!(
            transport
                .download(
                    "contract/segment.zms",
                    CONTENT.len() as u64,
                    &mut Vec::new()
                )
                .await,
            Err(TransportError::UnexpectedLength)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_sdk_create_repeat_and_same_length_conflict() {
        let server = MockServer::start().await;
        let transport = server.transport(Duration::from_secs(2)).await;
        exercise_contract(&transport, "contract").await;

        let requests = server.requests();
        let posts: Vec<_> = requests
            .iter()
            .filter(|request| request.method == Method::POST)
            .collect();
        assert_eq!(posts.len(), 3, "the conflicting POST remains conditional");
        assert!(posts.iter().all(|request| {
            request
                .uri
                .starts_with(&format!("/upload/storage/v1/b/{BUCKET}/o?"))
                && request.uri.contains("uploadType=multipart")
                && request.uri.contains("ifGenerationMatch=0")
                && request.uri.contains("contract%2Fsegment.zms")
        }));
        let expected_crc = format!("\"crc32c\":\"{}\"", encoded_crc32c(CONTENT));
        assert!(
            posts[0]
                .body
                .windows(expected_crc.len())
                .any(|window| { window == expected_crc.as_bytes() })
        );
        assert!(
            posts[0]
                .body
                .windows(CONTENT.len())
                .any(|window| window == CONTENT)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unclear_success_is_checked_with_streaming_get_not_metadata() {
        let server = MockServer::start().await;
        server
            .state
            .lock()
            .expect("mock state")
            .omit_upload_checksum = true;
        let transport = server.transport(Duration::from_secs(2)).await;

        let created = transport
            .create_only("contract/segment.zms", local_file(CONTENT))
            .await
            .expect("GET supplies the missing server evidence");
        assert_eq!(created, CreateOutcome::Created);
        assert_eq!(
            server
                .requests()
                .iter()
                .filter(|request| request.method == Method::GET)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn unavailable_verification_is_not_success() {
        let server = MockServer::start().await;
        {
            let mut state = server.state.lock().expect("mock state");
            state.object = Some(Bytes::from_static(CONTENT));
            state.deny_get = true;
        }
        let transport = server.transport(Duration::from_secs(2)).await;

        assert!(matches!(
            transport
                .create_only("contract/segment.zms", local_file(CONTENT))
                .await,
            Err(UploadError::Unverified)
        ));
        assert_eq!(
            server
                .requests()
                .iter()
                .filter(|request| request.method == Method::POST)
                .count(),
            1,
            "no blind create retry is allowed"
        );
    }

    #[tokio::test]
    async fn unknown_upload_result_is_bounded_and_verified_on_the_next_attempt() {
        let server = MockServer::start().await;
        server.state.lock().expect("mock state").upload_delay = Some(Duration::from_millis(200));
        let transport = server.transport(Duration::from_millis(50)).await;

        assert!(matches!(
            transport
                .create_only("contract/segment.zms", local_file(CONTENT))
                .await,
            Err(UploadError::Unverified)
        ));
        assert_eq!(
            server
                .requests()
                .iter()
                .filter(|request| request.method == Method::POST)
                .count(),
            1,
            "SDK create retries must be disabled"
        );

        server.state.lock().expect("mock state").upload_delay = None;
        let transport = server.transport(Duration::from_secs(2)).await;
        let verified = transport
            .create_only("contract/segment.zms", local_file(CONTENT))
            .await
            .expect("the committed object is verified by streaming GET");
        assert_eq!(verified, CreateOutcome::VerifiedExisting);
    }

    #[tokio::test]
    async fn missing_stored_content_length_is_unverified_for_nonempty_object() {
        let server = MockServer::start().await;
        {
            let mut state = server.state.lock().expect("mock state");
            state.object = Some(Bytes::from_static(CONTENT));
            state.omit_stored_content_length = true;
        }
        let transport = server.transport(Duration::from_secs(2)).await;

        assert!(matches!(
            transport
                .verify_existing(
                    "contract/segment.zms",
                    CONTENT.len() as u64,
                    Sha256::digest(CONTENT).into(),
                )
                .await,
            Err(UploadError::Unverified)
        ));
    }

    #[tokio::test]
    async fn larger_reported_length_is_rejected_by_get_and_upload_verification() {
        let server = MockServer::start().await;
        {
            let mut state = server.state.lock().expect("mock state");
            state.object = Some(Bytes::from_static(CONTENT));
            state.reported_full_size = Some(CONTENT.len() as u64 + 1);
            state.generation = 1;
        }
        let transport = server.transport(Duration::from_secs(2)).await;

        assert_eq!(
            transport
                .get_object("contract/segment.zms", CONTENT.len() + 1, None)
                .await,
            Err(TransportError::UnexpectedLength)
        );

        assert!(matches!(
            transport
                .verify_existing(
                    "contract/segment.zms",
                    CONTENT.len() as u64,
                    Sha256::digest(CONTENT).into(),
                )
                .await,
            Err(UploadError::Conflict)
        ));
    }

    #[tokio::test]
    #[ignore = "explicit opt-in: set KRONIKA_GCS_TEST_BUCKET and ADC; bucket must be preallocated"]
    async fn gcs_contract_against_opt_in_bucket() {
        let bucket = env::var("KRONIKA_GCS_TEST_BUCKET").expect("preallocated GCS test bucket");
        let transport = GcsTransport::connect(bucket, Duration::from_secs(30))
            .await
            .expect("connect native GCS transport with ADC");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let prefix = format!("kronika-transport-{}-{unique}", std::process::id());

        // Leave the objects in place for inspection.
        let key = format!("{prefix}/segment.zms");
        exercise_contract(&transport, &prefix).await;
        let version = exercise_http_transport_contract(&transport, &prefix, &key).await;
        let range = transport
            .get_range(&key, CONTENT.len() as u64, 2..7, &version)
            .await
            .expect("exact versioned range");
        assert_eq!(range.bytes, CONTENT[2..7]);
        assert_eq!(range.version, version);
        let listed = transport.list_page(&prefix, None).await.expect("LIST page");
        assert!(listed.entries.iter().any(|entry| entry.key == key));
    }
}
