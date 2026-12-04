# Paper driver

- Discover the installed public Paper API without starting plugins during offline inspection. Keep native class names, method signatures, and field names visible. Report unsupported types in discovery so a missing binding can be diagnosed.
- Discover broadly and execute only the selected capabilities. Use the same reflected binding to generate OpenAPI, validate input, and dispatch. Add conversion and resolution once per reusable type, such as a UUID-backed resource reference or `Location`.
- For new gameplay, use native discovery and TypeScript rules. `LegacyDemoBindings.kt` and `demo-aliases.json` are compatibility for the existing demos and recordings. Extend the driver only where the native API needs actual host mechanics, such as scheduling or contextual map rendering.
- Use public Paper APIs ahead of NMS or custom packets. Resolve live resources and perform Paper mutations on the tick thread. Synchronous local decisions must return without network calls; run transport, browser rendering, and image processing off tick.
- Export OpenAPI offline and compare it with the installed target using the same capability selection. Regenerate TypeScript through the CLI.
