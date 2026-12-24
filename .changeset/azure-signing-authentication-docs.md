---
"app-builder-lib": patch
---

docs: the Azure Trusted Signing options describe how the signer authenticates: Azure.Identity's `DefaultAzureCredential`, which tries the `AZURE_*` environment variables first and then the other credential sources of the build machine, such as a managed identity or an `az login` session (on macOS and Linux the signer runs under Wine and does not see the sign-ins of the host)
