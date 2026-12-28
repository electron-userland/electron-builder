---
"app-builder-lib": patch
---

docs: the Azure Trusted Signing options describe how the signer authenticates: Azure.Identity's `DefaultAzureCredential`, limited to the types in `allowedCredentials`, which tries the `AZURE_*` environment variables first and then the other allowed credential sources of the build machine, such as a managed identity or an `az login` session (on macOS and Linux the signer runs under Wine and does not see the sign-ins of the host)
