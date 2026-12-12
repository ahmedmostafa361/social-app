# AWS IAM for the API

The API talks to one S3 bucket and only to the `social-app/` prefix (`S3_KEY_PREFIX`). It uses a dedicated IAM user with the minimum permissions below.

## IAM user

- Name: `social-app-api`.
- Programmatic access only (access key). No console access, no password.
- Create the access key once. Put it only in `.env` and in the deploy secrets, never in the repo.
- Rotate the keys every 90 days: create a second key, deploy it, check the app works, then delete the old key.

## Policy

Attach this policy to the user. Replace `<bucket>` with the bucket name. If you use a different `S3_KEY_PREFIX`, change `social-app` in both places.

```json
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "ObjectAccessUnderPrefix",
            "Effect": "Allow",
            "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
            "Resource": "arn:aws:s3:::<bucket>/social-app/*"
        },
        {
            "Sid": "ListUnderPrefix",
            "Effect": "Allow",
            "Action": "s3:ListBucket",
            "Resource": "arn:aws:s3:::<bucket>",
            "Condition": {
                "StringLike": { "s3:prefix": "social-app/*" }
            }
        }
    ]
}
```

`s3:ListBucket` is needed because without it, HeadObject on a missing key returns 403 instead of 404, which breaks the upload `confirm` step.

Do not grant `s3:*`, bucket policy changes, or any other prefix.

## Bucket CORS

Needed for the browser to upload with a presigned PUT URL. Replace the origins with the real app origins.

```json
[
    {
        "AllowedOrigins": ["https://app.example.com"],
        "AllowedMethods": ["PUT"],
        "AllowedHeaders": ["Content-Type"],
        "ExposeHeaders": ["ETag"],
        "MaxAgeSeconds": 3000
    }
]
```

## Lambda

The upload trigger in `lambda/s3-upload-trigger` runs with its own execution role, not with the `social-app-api` user.

## Environment variables

| Name | Meaning |
| --- | --- |
| `S3_REGION` | Bucket region |
| `S3_BUCKET_NAME` | Bucket name |
| `S3_ACCESS_KEY` | Access key id of `social-app-api` |
| `S3_SECRET_KEY` | Secret key of `social-app-api` |
| `S3_KEY_PREFIX` | Key prefix, default `social-app` |
| `S3_ENDPOINT` | Custom endpoint. Empty for AWS |
| `S3_UPLOAD_URL_EXPIRES_SECONDS` | Lifetime of presigned upload URLs |
