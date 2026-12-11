---
"electron-publish": major
---

fix(publish): authenticate Bitbucket Cloud uploads with access tokens (Bearer auth)

Bitbucket Cloud is deprecating app passwords (https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens). The Bitbucket publisher now selects the auth scheme by whether a username is set: with a username it sends HTTP Basic auth (Bitbucket username + app password, or Atlassian account email + API token); without a username it sends the token as a repository/project/workspace access token via `Authorization: Bearer`. Previously a token was always sent as Basic auth using the repo owner as the username, so access tokens could not be used.

Set `BITBUCKET_USERNAME` (or `username` in the bitbucket publish configuration) when the token is an app password or an Atlassian API token; without a username the publisher warns.

See https://www.electron.build/docs/migration/v27-build-changes#bitbucket-cloud-publishing-token-without-username-uses-bearer-auth
