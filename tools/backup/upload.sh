#!/bin/sh
# Stores a file in the backup bucket, which needs only the right to write.
#
#   sh tools/backup/upload.sh <file> <name in the bucket>
#
# Needs ENDPOINT, BUCKET, KEY_ID and KEY (.github/workflows/backup.yml).
set -eu

host=${ENDPOINT#https://}
host=${host%/}
# s3.us-west-004.backblazeb2.com → us-west-004
region=$(printf '%s' "$host" | cut -d. -f2)

# The key goes in on standard input, as arguments can be read by other processes.
printf 'user = "%s:%s"\n' "$KEY_ID" "$KEY" |
  curl --config - --fail --silent --show-error --retry 4 --retry-all-errors \
    --aws-sigv4 "aws:amz:$region:s3" --output /dev/null \
    --upload-file "$1" "https://$host/$BUCKET/$2"
echo "Stored $2"
