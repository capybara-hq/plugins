FROM ghcr.io/capybara-hq/capybara-sandbox@sha256:f4693edd88f9b47a1984bf3047ae5edd66be69f717c565ef6b6db9a56833f6c5
USER 0:0
RUN --mount=type=bind,source=.,target=/dk2 /usr/bin/python3 -I /dk2/build.py
USER 1000:1000
