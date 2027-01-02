# Client wire

`@stendar/client-wire` is the raw client for the Stendar daemon. It frames a request, sends it over the pinned local transport, and parses the protocol envelope that comes back. It doesn't know what was asked, so nothing has checked the answer inside the envelope.

`connectInstallation` and `createInstallationClient` open it for an installation: they pin the certificate that the installation's trust record names.

The CLI and the MCP server call the daemon through `@stendar/operation-client`. The `operation-client-policy/no-wire-client` lint rule refuses any import of this package in their source, type imports included, except in the CLI modules it lists. Those still send ceremonies and the commands that haven't moved to the operation client.
