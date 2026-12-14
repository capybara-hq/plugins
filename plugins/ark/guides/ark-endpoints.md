# Check Ark endpoint discovery

Choose the region and enter the inference API key to list models through `/models`.
Management keys are optional. With full access, Ark uses them to list inference
endpoints through `ListEndpoints`. In isolated mode, signed discovery is unavailable
and Ark uses only the data-plane catalog.

::check ark-endpoints Check how management keys affect endpoint discovery
