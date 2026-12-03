"""Single PUT / specific-version GET. No list, latest, delete or bucket provisioning."""

import base64
import json
import shutil
import time
import uuid
from datetime import datetime, timezone

from common import (HEX, MAX_DUMP, MIB, UUID, file_digest, json_bytes, matches, private_dir,
                    read_private, require, run, seal)

DAY = 86400
RETENTION = 35 * DAY


def config(value):
    require(isinstance(value, dict) and set(value) == {
        'account', 'region', 'bucket', 'key', 'kms', 'source_system', 'source_az', 'source_volume',
        'release_sha256'}, 'configuration fields')
    region, account = value['region'], value['account']
    require(matches(r'(us|eu|ap|sa|ca|af|me|il|mx)-[a-z]+-[1-9]', region)
            and matches(r'[0-9]{12}', account), 'commercial region or account')
    require(matches(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', value['bucket'])
            and '--' not in value['bucket'] and not value['bucket'].endswith('-s3alias')
            and not value['bucket'].startswith(('sthree-', 'amzn-s3-demo-')),
            'general purpose bucket name')
    require(matches(r'demousd/(daily|weekly)/' + UUID + r'\.dump', value['key']), 'object key')
    require(matches(f'arn:aws:kms:{region}:{account}:key/' + UUID, value['kms']), 'KMS key ARN')
    require(matches(region + '[a-z]', value['source_az'])
            and matches('vol-[a-f0-9]{17}', value['source_volume'])
            and matches('[1-9][0-9]{12,19}', value['source_system'])
            and matches(HEX, value['release_sha256']), 'source evidence')
    return value


def version(value):
    require(matches('[A-Za-z0-9._+/=-]{1,1024}', value) and value.lower() not in {'latest', 'null'}
            and not value.startswith('-'), 'specific version required')
    return value


def checksum(sha):
    require(matches(HEX, sha), 'invalid digest')
    return base64.b64encode(bytes.fromhex(sha)).decode()


def aws(region, service, operation, *args, cap=MIB):
    endpoint = 's3' if service == 's3api' else service
    data = run(['aws', '--no-cli-pager', '--region', region, '--endpoint-url',
                f'https://{endpoint}.{region}.amazonaws.com', '--output', 'json',
                '--cli-connect-timeout', '5', '--cli-read-timeout', '60', service, operation,
                *args], seconds=180, cap=cap)
    return json.loads(data)


class S3:
    mode = 'aws'

    def __init__(self, cfg):
        self.cfg = config(cfg)

    def call(self, op, *args, cap=MIB):
        c = self.cfg
        return aws(c['region'], 's3api', op, '--bucket', c['bucket'], '--expected-bucket-owner',
                   c['account'], *args, cap=cap)

    def check(self):
        c = self.cfg
        require(aws(c['region'], 'sts', 'get-caller-identity')['Account'] == c['account'],
                'AWS account')
        location = self.call('get-bucket-location')['LocationConstraint']
        require(({None: 'us-east-1', 'EU': 'eu-west-1'}.get(location, location)) == c['region'],
                'bucket region')
        require(self.call('get-bucket-versioning').get('Status') == 'Enabled', 'versioning')
        lock = self.call('get-object-lock-configuration')['ObjectLockConfiguration']
        require(lock.get('ObjectLockEnabled') == 'Enabled', 'Object Lock')
        block = self.call('get-public-access-block')['PublicAccessBlockConfiguration']
        require(all(block.get(k) is True for k in ('BlockPublicAcls', 'IgnorePublicAcls',
                    'BlockPublicPolicy', 'RestrictPublicBuckets')), 'public access block')
        require(self.call('get-bucket-policy-status')['PolicyStatus']['IsPublic'] is False,
                'bucket policy')
        rules = self.call('get-bucket-ownership-controls')['OwnershipControls']['Rules']
        require(rules == [{'ObjectOwnership': 'BucketOwnerEnforced'}], 'object ownership')

    def put(self, path, sha, until):
        self.check()
        c = self.cfg
        deadline = datetime.fromtimestamp(until, timezone.utc).isoformat()
        r = self.call('put-object', '--key', c['key'], '--body', str(path), '--if-none-match', '*',
                      '--storage-class', 'STANDARD', '--server-side-encryption', 'aws:kms',
                      '--ssekms-key-id', c['kms'], '--object-lock-mode', 'COMPLIANCE',
                      '--object-lock-retain-until-date', deadline, '--checksum-algorithm', 'SHA256',
                      '--checksum-sha256',
                      checksum(sha))
        require(r.get('ServerSideEncryption') == 'aws:kms' and r.get('SSEKMSKeyId') == c['kms']
                and r.get('ChecksumSHA256') == checksum(sha), 'upload confirmation')
        return version(r.get('VersionId'))

    def get(self, rec, path):
        self.check()
        c = self.cfg
        args = ('--key', c['key'], '--version-id', version(rec['version']))
        r = self.call('head-object', *args)
        self.metadata(r, rec)
        r = self.call('get-object', *args, '--checksum-mode', 'ENABLED', str(path), cap=rec['size'])
        self.metadata(r, rec)
        require(r.get('ChecksumSHA256') == checksum(rec['sha256']), 'download checksum')

    def metadata(self, r, rec):
        require(r.get('VersionId') == rec['version'] and r.get('ContentLength') == rec['size']
                and r.get('StorageClass', 'STANDARD') == 'STANDARD'
                and r.get('ServerSideEncryption') == 'aws:kms' and r.get('SSEKMSKeyId') ==
                self.cfg['kms'] and r.get('ObjectLockMode') == 'COMPLIANCE', 'object metadata')
        ts = datetime.fromisoformat(r['ObjectLockRetainUntilDate'].replace('Z', '+00:00'))
        require(ts.tzinfo and ts.timestamp() >= rec['retain_until'] > time.time(), 'retention')


class Fixture:
    """Local private files, NOT a security model for S3. No AWS calls."""

    mode = 'fixture'

    def __init__(self, cfg, root):
        self.cfg = config(cfg)
        self.root = private_dir(root)

    def paths(self, ver):
        version(ver)
        require(matches(UUID, ver), 'fixture version')
        return self.root / (ver + '.dump'), self.root / (ver + '.json')

    def put(self, path, sha, until):
        ver = str(uuid.uuid4())
        archive, meta = self.paths(ver)
        require(file_digest(path) == sha, 'fixture upload')

        with path.open('rb') as src, archive.open('xb') as dst:
            shutil.copyfileobj(src, dst, MIB)

        seal(meta, json_bytes(dict(config=self.cfg, version=ver, retain_until=until)))
        return ver

    def get(self, rec, path):
        archive, meta = self.paths(rec['version'])
        expected = dict(config=self.cfg, version=rec['version'], retain_until=rec['retain_until'])
        require(json.loads(read_private(meta)) == expected, 'fixture destination or version')
        require(not archive.is_symlink() and archive.stat().st_size == rec['size'] <= MAX_DUMP,
                'fixture size')

        with archive.open('rb') as src, path.open('xb') as dst:
            for _ in range((rec['size'] + MIB - 1) // MIB):
                dst.write(src.read(MIB))

            require(not src.read(1), 'fixture overflow')
