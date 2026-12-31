# Dedicated eufy account

A separate eufy account for Homebridge is recommended, not required: Homebridge and the official app can
share one account. A guest account limits Homebridge to the home and devices you share, keeps your main
password off the Homebridge host, and is revoked by removing the share.

Each Homebridge install signs in as its own device, so several can share one account. An install set up
before 5.2.0 keeps its earlier device id while it holds a session. If two of those keep signing each other
out, stop one, delete `accounts` inside its `homebridge-eufy` storage folder, start it and sign in again.

1. Create a secondary account with a different email address.
2. From the primary account, share only the required home and devices.
3. Accept and verify the share in the official eufy app.
4. Use the same account country/region during Homebridge setup.
5. Authenticate the secondary account in the plugin custom UI.

See eufy's [sharing guide](https://support.eufylife.com/s/article/Share-Your-eufySecurity-Devices-With-Your-Family).
