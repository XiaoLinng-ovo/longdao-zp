# P0 offline image. Production pinning, egress and profile storage are NOT implemented here.
ARG CHANNEL_DESKTOP_BASE=debian:bookworm-slim
FROM ${CHANNEL_DESKTOP_BASE}
ARG CHANNEL_DESKTOP_REUSE_RUNTIME=0
USER root
RUN if [ "$CHANNEL_DESKTOP_REUSE_RUNTIME" = "1" ]; then \
      test "$(id -u desktop)" = "10001"; \
    else \
      apt-get update && apt-get install -y --no-install-recommends \
    chromium chromium-sandbox xvfb xauth xclip openbox python3 python3-pip python3-pil python3-xlib python3-pyatspi dbus-x11 at-spi2-core fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 desktop \
    && useradd --uid 10001 --gid desktop --create-home --shell /usr/sbin/nologin desktop; \
    fi
RUN command -v pip3 || (apt-get update && apt-get install -y --no-install-recommends python3-pip ca-certificates && rm -rf /var/lib/apt/lists/*)
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY requirements.txt ./requirements.txt
RUN pip3 install --break-system-packages --no-cache-dir -r requirements.txt
WORKDIR /opt/channel-desktop
COPY --chown=root:root desktop_agent ./desktop_agent
COPY --chown=root:root fixtures ./fixtures
COPY --chown=root:root entrypoint.sh ./entrypoint.sh
RUN chmod 755 ./entrypoint.sh
USER 10001:10001
ENV HOME=/home/desktop LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# Private Playwright pipe, no TCP debugger or disabled browser sandbox.
ENTRYPOINT ["/opt/channel-desktop/entrypoint.sh"]
