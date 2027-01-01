#!/usr/bin/env bash
# Test collector uploads, catalog recovery and Web reads against a local RustFS bucket.
# Requires curl, unzip, sha256sum, cmp, Python 3 with boto3, and the GNU Rust target.
set -euo pipefail

if (($# != 0)); then
    echo "Usage: scripts/test-s3-archive.sh" >&2
    exit 2
fi

readonly rustfs_version=1.1.0
readonly rustfs_archive=rustfs-linux-x86_64-gnu-v1.1.0.zip
readonly rustfs_sha256=09ff3c593fea638645f071605716335203fc10c4fa6ee7b3855dc3be14819068
readonly rust_target=x86_64-unknown-linux-gnu
readonly bucket=kronika-archive-test
readonly region=us-east-1
readonly root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || {
    echo "This pinned RustFS release supports only Linux x86_64." >&2
    exit 1
}
for tool in cargo curl unzip sha256sum cmp python3; do
    command -v "$tool" >/dev/null || {
        echo "Missing required tool: $tool" >&2
        exit 1
    }
done
python3 -c 'import boto3' 2>/dev/null || {
    echo "Python 3 boto3 is required for independent bucket creation and download." >&2
    exit 1
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/kronika-s3-archive.XXXXXX")
server_pid=
collector_pid=
reader_test_pid=
cleanup() {
    local status=$?
    if [[ -n $reader_test_pid ]]; then
        kill "$reader_test_pid" 2>/dev/null || true
        wait "$reader_test_pid" 2>/dev/null || true
    fi
    if [[ -n $collector_pid ]]; then
        kill "$collector_pid" 2>/dev/null || true
        wait "$collector_pid" 2>/dev/null || true
    fi
    if [[ -n $server_pid ]]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
    fi
    if ((status != 0)); then
        echo "=== collector stderr (tail) ===" >&2
        tail -n 60 "$scratch/collector.stderr" 2>/dev/null >&2 || true
        echo "=== server log (tail) ===" >&2
        tail -n 40 "$scratch/server.log" 2>/dev/null >&2 || true
    fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$scratch/data" "$scratch/home"
url="https://github.com/rustfs/rustfs/releases/download/$rustfs_version/$rustfs_archive"
curl --fail --location --silent --show-error \
    --proto '=https' --proto-redir '=https' \
    --connect-timeout 20 --max-time 600 --retry 3 --retry-delay 2 --retry-all-errors \
    --output "$scratch/rustfs.zip" "$url"
printf '%s  %s\n' "$rustfs_sha256" "$scratch/rustfs.zip" | sha256sum --check --strict
unzip -q "$scratch/rustfs.zip" rustfs -d "$scratch"
[[ $("$scratch/rustfs" --version | head -n 1) == "rustfs $rustfs_version" ]]
echo "Verified official RustFS $rustfs_version: $url"
echo "SHA256: $rustfs_sha256"

server_port=$(python3 - <<'PY'
import socket
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    print(sock.getsockname()[1])
PY
)
endpoint="http://127.0.0.1:$server_port"
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

stop_server() {
    if [[ -n $server_pid ]]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
        server_pid=
    fi
}

start_server() {
    : >"$scratch/server.log"
    env -i PATH="$PATH" HOME="$scratch/home" \
        RUSTFS_ACCESS_KEY=kronika-test RUSTFS_SECRET_KEY=kronika-test-secret \
        RUSTFS_OBS_ENDPOINT= \
        "$scratch/rustfs" server --address "127.0.0.1:$server_port" --region "$region" \
        "$scratch/data" >"$scratch/server.log" 2>&1 &
    server_pid=$!
    for attempt in $(seq 1 120); do
        if ! kill -0 "$server_pid" 2>/dev/null; then
            echo "RustFS exited during startup." >&2
            exit 1
        fi
        if curl --fail --silent --noproxy '*' --max-time 1 --output /dev/null \
            "$endpoint/health" 2>/dev/null; then
            return 0
        fi
        sleep 0.25
    done
    echo "RustFS did not become healthy on loopback." >&2
    exit 1
}

start_server

# Keep every request on loopback, regardless of the user's AWS settings.
unset AWS_SESSION_TOKEN AWS_SECURITY_TOKEN AWS_PROFILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN \
    AWS_ROLE_SESSION_NAME AWS_ENDPOINT_URL AWS_ENDPOINT_URL_S3
export AWS_ACCESS_KEY_ID=kronika-test
export AWS_SECRET_ACCESS_KEY=kronika-test-secret
export AWS_EC2_METADATA_DISABLED=true
export AWS_REGION=$region AWS_DEFAULT_REGION=$region
export AWS_CONFIG_FILE="$scratch/aws-config" AWS_SHARED_CREDENTIALS_FILE="$scratch/aws-credentials"

cat >"$scratch/s3_probe.py" <<'EOF_S3'
import sys
import boto3
from botocore.config import Config

client = boto3.client(
    "s3",
    endpoint_url=sys.argv[1],
    region_name="us-east-1",
    config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
)
bucket = "kronika-archive-test"
command = sys.argv[2]
if command == "create":
    client.create_bucket(Bucket=bucket)
elif command == "get":
    body = client.get_object(Bucket=bucket, Key=sys.argv[3])["Body"].read()
    with open(sys.argv[4], "wb") as out:
        out.write(body)
elif command == "missing":
    try:
        client.get_object(Bucket=bucket, Key=sys.argv[3])
    except client.exceptions.NoSuchKey:
        pass
    else:
        raise SystemExit("Deleted local segment appeared in the bucket.")
elif command == "keys":
    resp = client.list_objects_v2(Bucket=bucket, Prefix="integration/collector/")
    print("\n".join(item["Key"] for item in resp.get("Contents", [])))
elif command == "delete":
    client.delete_object(Bucket=bucket, Key=sys.argv[3])
elif command == "put":
    with open(sys.argv[4], "rb") as source:
        client.put_object(Bucket=bucket, Key=sys.argv[3], Body=source)
else:
    raise SystemExit(2)
EOF_S3
python3 "$scratch/s3_probe.py" "$endpoint" create

cd "$root"
KRONIKA_S3_TEST_ENDPOINT="$endpoint" \
KRONIKA_S3_TEST_BUCKET="$bucket" \
KRONIKA_S3_TEST_REGION="$region" \
    cargo test --locked --target "$rust_target" -p kronika-archive \
    s3::tests::s3_contract_against_opt_in_endpoint \
    -- --ignored --exact --nocapture 2>&1 | tee "$scratch/contract-test.log"
if ! grep -q '^test result: ok\. 1 passed; 0 failed;' "$scratch/contract-test.log"; then
    echo "Expected exactly one passing S3 contract test." >&2
    exit 1
fi

cargo build --locked --target "$rust_target" -p kronika-collector -p kronika-web
target_dir=$(cargo metadata --locked --no-deps --format-version 1 | python3 -c \
    'import json, sys; print(json.load(sys.stdin)["target_directory"])')
collector="$target_dir/$rust_target/debug/kronika-collector"
[[ -x $collector ]]
mkdir "$scratch/storage"
env -i PATH="$PATH" HOME="$scratch/home" \
    AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" \
    AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" \
    AWS_EC2_METADATA_DISABLED=true AWS_REGION="$region" AWS_DEFAULT_REGION="$region" \
    NO_PROXY="$NO_PROXY" no_proxy="$no_proxy" \
    "$collector" --storage-dir "$scratch/storage" --interval-s 0 \
    --archive-provider s3 --archive-bucket "$bucket" \
    --archive-prefix integration/collector --archive-region "$region" \
    --archive-endpoint "$endpoint" \
    >"$scratch/collector.stdout" 2>"$scratch/collector.stderr" &
collector_pid=$!

for attempt in $(seq 1 120); do
    if ! kill -0 "$collector_pid" 2>/dev/null; then
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    if grep -q '^ready$' "$scratch/collector.stdout"; then
        break
    fi
    if ((attempt == 120)); then
        echo "Collector did not become ready." >&2
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    sleep 0.25
done
kill -USR2 "$collector_pid"

zms=
for attempt in $(seq 1 240); do
    if ! kill -0 "$collector_pid" 2>/dev/null; then
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    zms=$(find "$scratch/storage" -type f -name '*.zms' -print -quit)
    if [[ -n $zms ]]; then
        break
    fi
    if ((attempt == 240)); then
        echo "Collector did not publish a closed ZMS." >&2
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    sleep 0.25
done

relative=${zms#"$scratch/storage/"}
key="integration/collector/$relative"

uploaded=
for attempt in $(seq 1 240); do
    if python3 "$scratch/s3_probe.py" "$endpoint" get "$key" "$scratch/downloaded.zms" 2>/dev/null; then
        uploaded=1
        break
    fi
    if ! kill -0 "$collector_pid" 2>/dev/null; then
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    if ((attempt == 240)); then
        echo "Collector did not upload the closed ZMS to RustFS." >&2
        cat "$scratch/collector.stderr" >&2
        exit 1
    fi
    sleep 0.25
done
[[ -n $uploaded ]]
grep -q 'archive_uploaded' "$scratch/collector.stderr"
cmp --silent "$zms" "$scratch/downloaded.zms"
downloaded_sha256=$(sha256sum "$scratch/downloaded.zms" | cut -d' ' -f1)
echo "Collector ZMS: $key"
echo "Downloaded SHA256 matches local ZMS: $downloaded_sha256"

# Simulate local rotation during an outage. Only the surviving file should upload.

close_new_segment() {
    local before after attempt
    before=$(find "$scratch/storage" -type f -name '*.zms' | sort)
    for attempt in $(seq 1 60); do
        kill -USR2 "$collector_pid"
        sleep 0.5
        after=$(find "$scratch/storage" -type f -name '*.zms' | sort)
        new_file=$(comm -13 <(echo "$before") <(echo "$after") | head -n 1)
        if [[ -n $new_file ]]; then
            printf '%s\n' "$new_file"
            return 0
        fi
    done
    echo "Collector did not close a new segment within 30 seconds." >&2
    return 1
}

stop_server
outage_first=$(close_new_segment)
outage_second=$(close_new_segment)
kill -0 "$collector_pid"
[[ -f $outage_first && -f $outage_second ]]

survivor=$outage_first
dropped=$outage_second
survivor_key="integration/collector/${survivor#"$scratch/storage/"}"
dropped_key="integration/collector/${dropped#"$scratch/storage/"}"
rm -f -- "$dropped"

start_server
echo "S3 restarted; waiting for background delivery without restarting the collector."
for attempt in $(seq 1 240); do
    if python3 "$scratch/s3_probe.py" "$endpoint" get "$survivor_key" "$scratch/survivor.zms" 2>/dev/null; then
        break
    fi
    kill -0 "$collector_pid"
    if ((attempt == 240)); then
        echo "Surviving segment was not delivered after S3 recovery." >&2
        exit 1
    fi
    sleep 0.5
done
cmp --silent "$survivor" "$scratch/survivor.zms"

# Check again after the worker has had time to process its old file list.
sleep 5
python3 "$scratch/s3_probe.py" "$endpoint" missing "$dropped_key"
kill -0 "$collector_pid"
echo "Outage recovery passed: survivor uploaded, dropped segment skipped, collector alive."

# The Rust test signals when we can stop the collector and remove test objects.
control="$scratch/control"
mkdir "$control"
segment_id=$(basename "$zms" .zms)
[[ $segment_id =~ ^[0-9]+$ ]]
KRONIKA_S3_TEST_ENDPOINT="$endpoint" \
KRONIKA_S3_TEST_BUCKET="$bucket" \
KRONIKA_S3_TEST_REGION="$region" \
KRONIKA_S3_TEST_PREFIX=integration/collector \
KRONIKA_S3_TEST_SEGMENT_ID="$segment_id" \
KRONIKA_S3_TEST_REFERENCE="$scratch/downloaded.zms" \
KRONIKA_S3_TEST_LOCAL_ZMS="$zms" \
KRONIKA_S3_TEST_CONTROL="$control" \
KRONIKA_S3_TEST_CACHE="$scratch/reader-cache" \
    cargo test --locked --target "$rust_target" -p kronika-archive --test s3_archive \
    s3_archive_reader_rebuild_and_lifecycle_against_loopback \
    -- --ignored --exact --nocapture >"$scratch/reader-test.log" 2>&1 &
reader_test_pid=$!

for action in stop-collector delete-head delete-zms restore-zms; do
    request="$control/$action"
    requested=
    for attempt in $(seq 1 600); do
        if [[ -e $request ]]; then
            requested=1
            break
        fi
        if ! kill -0 "$reader_test_pid" 2>/dev/null; then
            break
        fi
        sleep 0.25
    done
    if [[ -z $requested ]]; then
        reader_status=0
        wait "$reader_test_pid" || reader_status=$?
        reader_test_pid=
        cat "$scratch/reader-test.log" >&2
        ((reader_status != 0)) || reader_status=1
        exit "$reader_status"
    fi
    case $action in
        stop-collector)
            kill -TERM "$collector_pid"
            collector_status=0
            wait "$collector_pid" || collector_status=$?
            collector_pid=
            ((collector_status == 0)) || exit "$collector_status"
            rm -f -- "$zms"
            ;;
        delete-head)
            # Opening one hour must not download the other.
            fixture=2026/09/05/1788634798821275.zms
            mkdir -p "$scratch/hybrid/$(dirname "$fixture")"
            cp bins/kronika-demo/fixtures/github-pages-hour.zms "$scratch/hybrid/$fixture"
            python3 "$scratch/s3_probe.py" "$endpoint" put "integration/collector/$fixture" "$scratch/hybrid/$fixture"
            python3 "$scratch/s3_probe.py" "$endpoint" put integration/collector/2026/09/21/1789981175175603.zms \
                bins/kronika-demo/fixtures/github-pages-hour-20260921T085946Z.zms
            python3 "$scratch/s3_probe.py" "$endpoint" delete integration/collector/_index/head.json.zst
            ;;
        delete-zms)
            python3 "$scratch/s3_probe.py" "$endpoint" delete "$key"
            ;;
        restore-zms)
            python3 "$scratch/s3_probe.py" "$endpoint" put "$key" "$scratch/downloaded.zms"
            ;;
    esac
    : >"$request.done"
done

reader_status=0
wait "$reader_test_pid" || reader_status=$?
reader_test_pid=
cat "$scratch/reader-test.log"
((reader_status == 0)) || exit "$reader_status"
if ! grep -q '^test result: ok\. 1 passed; 0 failed; 0 ignored;' "$scratch/reader-test.log"; then
    echo "Expected exactly one passing archive reader test." >&2
    exit 1
fi

web="$target_dir/$rust_target/debug/kronika-web"
python3 scripts/test-s3-web.py "$web" "$endpoint" "$scratch" archive
python3 scripts/test-s3-web.py "$web" "$endpoint" "$scratch" hybrid

bucket_keys=$(python3 "$scratch/s3_probe.py" "$endpoint" keys)
if echo "$bucket_keys" | grep -Eq 'active\.wal$|\.idx$|\.tmp|archive\.pending'; then
    echo "Local WAL, IDX, temporary or journal files reached the bucket:" >&2
    echo "$bucket_keys" >&2
    exit 1
fi
echo "Catalog rebuild, object removal and restore passed."
stop_server
# Force an offline rebuild. Web must not save an index based on incomplete history.
rm -- "$scratch/web-cache"/archive-*/2026/09/05/1788634798821275.idx
python3 scripts/test-s3-web.py "$web" "$endpoint" "$scratch" offline
echo "RustFS integration passed."
