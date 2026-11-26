FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends util-linux python3 python3-pil xvfb x11vnc websockify openbox xdotool scrot chromium xterm dbus-x11 fonts-dejavu-core ca-certificates curl tini x11-xserver-utils feh && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 -s /bin/bash desktop && mkdir -p /data /run/assistant && chmod 700 /run/assistant
COPY bridge.py /opt/bridge.py
COPY start.html /opt/start.html
COPY make-wallpaper.py /opt/make-wallpaper.py
RUN python3 /opt/make-wallpaper.py && chmod 644 /opt/wallpaper.png /opt/start.html
EXPOSE 8090 6080
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["python3","/opt/bridge.py"]
