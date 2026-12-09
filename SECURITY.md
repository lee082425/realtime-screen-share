# Security

This repository is a development prototype.

Before exposing the service to the public internet:

- Add an access token or user authentication to every page, API and WebSocket.
- Keep separate permissions for the broadcaster and viewers.
- Limit TURN allocations and API request rates.
- Use a firewall and forward only the required TCP/UDP ports.
- Do not enable DMZ for the host computer.
- Rotate TURN credentials and remove temporary port-forward rules when finished.

Never commit private certificate keys, `.env` files, runtime logs, access tokens or user media.
