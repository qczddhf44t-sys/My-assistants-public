FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends util-linux python3 python3-pil xvfb x11vnc websockify openbox xdotool xclip scrot chromium xterm dbus-x11 fonts-dejavu-core ca-certificates curl tini x11-xserver-utils feh ffmpeg file && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 -s /bin/bash desktop && mkdir -p /data /run/assistant /home/desktop/Downloads /etc/chromium/policies/managed && chmod 700 /run/assistant && chown 1000:1000 /home/desktop/Downloads \
 && printf '%s\n' '{"PromptForDownloadLocation":false,"DownloadRestrictions":0,"DefaultDownloadDirectory":"/home/desktop/Downloads"}' > /etc/chromium/policies/managed/assistant.json
COPY bridge.py /opt/bridge.py
COPY wallpaper.py /opt/wallpaper.py
COPY --chmod=755 desktop-browser /opt/desktop-browser
COPY menu.xml /etc/xdg/openbox/menu.xml
EXPOSE 8090 6080
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["python3","/opt/bridge.py"]
