# Omega computer-use desktop: a small Linux desktop an agent operates by screenshots, mouse and keyboard.
#
# A virtual X display (Xvfb) with a small window manager (JWM: title bars, a task bar and a wallpaper with a one-line hint that a small watcher swaps for the same wallpaper without the hint while an app window is open, no launcher)
# and a few X apps, nothing else. The agent never sees
# the host: `@omega/computer-use-provider` starts this image with no network, as a non-root user, with a
# read-only root filesystem, and drives it only through `docker exec` (xdotool for input, scrot for
# screenshots, ffmpeg for a pushed frame stream). A person watches or takes over through x11vnc, which listens on the container's loopback
# only and is reached through a `docker exec` tunnel, so no port is ever published.
#
#   docker build -t omega-computer-use:local docker/computer-use
#
#   :99   Xvfb display, SCREEN_GEOMETRY (default 1280x800x24); -nolisten tcp
#   apps  xterm (terminal), xedit (text editor), xcalc (calculator), xclock
#   5900  x11vnc, loopback only, started on demand for a take-over
#   ffmpeg  one long-lived x11grab capture streams pushed frames to the provider (`frames()`), pointer drawn in
#
# Build stage: a minimal ffmpeg for the one capture the desktop runs (x11grab in, MJPEG or PNG out through a pipe).
# The source tarball is pinned by sha256; nothing else from ffmpeg is built.
# Release builds use these two values as written and do not pass --build-arg FFMPEG_VERSION or FFMPEG_SHA256.
# The 5.1.6 tarball was checked once against the FFmpeg release signing key
# FCF986EA15E6E293A5644F10B4322F04D67658D8 (good signature).
# The computer-use provider maintainers track 5.1.x point releases and advisories for xcbgrab, rawvideo, mjpeg, png and swscale,
# and bump both values together.
# Base image: all three stages start from the one Debian image this digest names, so a build today and a build next month start from
# the same base. The digest is the multi-platform index of debian:bookworm-slim, read with `docker pull debian:bookworm-slim` and
# `docker inspect --format '{{index .RepoDigests 0}}' debian:bookworm-slim`. The computer-use provider maintainers bump it, together with
# Debian security updates. Release builds use DEBIAN_DIGEST as written and do not pass --build-arg DEBIAN_DIGEST.
# The digest is written out once, in the guard stage below; every other stage starts from that stage, and the guard fails the build
# when --build-arg DEBIAN_DIGEST names any other value.
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS pin-guard
ARG DEBIAN_DIGEST=sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN [ "$DEBIAN_DIGEST" = "sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc" ] || { echo "DEBIAN_DIGEST must be the pinned digest sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc" >&2; exit 1; }

FROM pin-guard AS encoder
ARG FFMPEG_VERSION=5.1.6
ARG FFMPEG_SHA256=f4fa066278f7a47feab316fef905f4db0d5e9b589451949740f83972b30901bd
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl pkg-config xz-utils nasm \
      libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev libxcb-shape0-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
    && echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c - \
    && mkdir /tmp/ffmpeg-src && tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/ffmpeg-src --strip-components=1 \
    && cd /tmp/ffmpeg-src \
    && ./configure --prefix=/opt/ffmpeg --disable-everything --disable-autodetect --disable-doc --disable-debug \
         --disable-ffplay --disable-ffprobe --enable-small \
         --enable-libxcb --enable-libxcb-shm --enable-libxcb-xfixes --enable-libxcb-shape --enable-zlib \
         --enable-indev=xcbgrab --enable-decoder=rawvideo --enable-encoder=mjpeg,png \
         --enable-muxer=image2pipe --enable-protocol=pipe --enable-filter=scale,format,null,buffer,buffersink,nullsink \
    && make -j"$(nproc)" && make install && strip /opt/ffmpeg/bin/ffmpeg

# Build stage: the wallpaper, drawn once with Pillow and the DejaVu fonts (a dark gradient, the name and a one-line hint).
# The desktop's own ffmpeg is the minimal capture build above and has no drawing filters; only the PNG leaves this stage.
FROM pin-guard AS wallpaper
RUN apt-get update && apt-get install -y --no-install-recommends python3-pil fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
COPY wallpaper.py /tmp/wallpaper.py
RUN python3 /tmp/wallpaper.py /tmp/wallpaper.png /tmp/xterm-icon.png /tmp/wallpaper-bare.png

FROM pin-guard

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Etc/UTC \
    LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      xfonts-base \
      jwm \
      fonts-dejavu-core \
      xdotool \
      scrot \
      x11-utils \
      libxcb1 libxcb-shm0 libxcb-xfixes0 libxcb-shape0 zlib1g \
      x11-apps \
      xterm \
      x11vnc \
      feh \
      socat \
      dumb-init \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*

COPY --from=encoder /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg

# One unprivileged user owns the session. The provider runs the container as this uid.
# Build the system font cache now. Without it the first program to ask fontconfig for a font (the window manager, on every
# start) builds a cache of its own in the container's home, about 0.4 s, before the desktop is ready.
RUN fc-cache -f

RUN useradd --create-home --uid 1000 --shell /bin/bash omega
# A bare prompt, appended after the distribution's own ~/.bashrc so it wins: no user, container id or folder name (the workspace folder carries an id).
RUN printf '%s\n' "PS1='\$ '" >> /home/omega/.bashrc && chown omega:omega /home/omega/.bashrc

COPY entrypoint.sh /usr/local/bin/omega-desktop
COPY window-background.sh /usr/local/bin/omega-window-background
COPY jwmrc.xml /etc/jwm/system.jwmrc
# The terminal's look (dark, DejaVu Sans Mono 12) as X application defaults, found through XAPPLRESDIR below.
COPY xterm-defaults /usr/local/share/omega/app-defaults/XTerm
# The wallpaper from its build stage.
COPY --from=wallpaper /tmp/wallpaper.png /usr/local/share/omega/wallpaper.png
COPY --from=wallpaper /tmp/wallpaper-bare.png /usr/local/share/omega/wallpaper-bare.png
COPY --from=wallpaper /tmp/xterm-icon.png /usr/local/share/omega/xterm-icon.png
RUN chmod 0644 /usr/local/share/omega/wallpaper.png /usr/local/share/omega/wallpaper-bare.png /usr/local/share/omega/xterm-icon.png
RUN chmod 0755 /usr/local/share/omega /usr/local/share/omega/app-defaults && chmod 0644 /usr/local/share/omega/app-defaults/XTerm
RUN chmod 0755 /usr/local/bin/omega-desktop /usr/local/bin/omega-window-background && chmod 0644 /etc/jwm/system.jwmrc

ENV DISPLAY=:99 \
    XAPPLRESDIR=/usr/local/share/omega/app-defaults/ \
    SCREEN_GEOMETRY=1280x800x24 \
    HOME=/home/omega

USER omega
WORKDIR /home/omega

ARG OMEGA_VERSION=1.9.0
LABEL org.opencontainers.image.title="omega-computer" \
      org.opencontainers.image.description="Sandboxed X desktop for Omega computer-use agents" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"

ENTRYPOINT ["dumb-init", "--"]
CMD ["/usr/local/bin/omega-desktop"]
