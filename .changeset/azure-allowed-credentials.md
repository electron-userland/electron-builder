---
"app-builder-lib": major
---

feat(win): Azure Trusted Signing authenticates only with the credential types in `win.sign.allowedCredentials`, by default `EnvironmentCredential` and `WorkloadIdentityCredential`. Every other type of the `DefaultAzureCredential` chain (managed identity, Azure CLI, Azure PowerShell, developer tool sign-ins) is excluded through the DLib's `ExcludeCredentials` or the legacy PowerShell `-Exclude<Type>` switches. To sign with one of them, list it in `allowedCredentials`; a later configuration layer (`extends` child, programmatic or `-c` configuration) replaces an earlier layer's list. When `allowedCredentials` is unset the build warns once. An `ExcludeCredentials` entry in `additionalMetadata` is passed through unchanged, warns once that the types it does not exclude stay enabled, and cannot be combined with `allowedCredentials`. See https://www.electron.build/docs/migration/v27-build-changes#azure-trusted-signing-allowed-credentials
