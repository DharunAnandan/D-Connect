#!/bin/sh
# D-Connect: set up "take calls on this PC" (run once, as yourself, in a terminal).
# The Snap Store version of D-Connect can't change system settings itself, so this does what its
# "Set up call audio" button does in the .deb version:
#  - installs PipeWire + WirePlumber next to PulseAudio (apt asks for your password)
#  - PulseAudio stays your sound system; PipeWire only takes the phone's hands-free call link
#  - lets your user create the virtual touchpad/keyboard (/dev/uinput) for the Remote page
# Safe to run again.
set -e

need="pipewire wireplumber libspa-0.2-bluetooth gstreamer1.0-pipewire gstreamer1.0-pulseaudio"
missing=""
for p in $need; do
  dpkg-query -W -f '${db:Status-Abbrev}' "$p" 2>/dev/null | grep -q '^ii' || missing="$missing $p"
done
if [ -n "$missing" ]; then
  echo "Installing:$missing"
  sudo apt-get install -y $missing
fi

echo "Keeping PulseAudio as your sound system..."
systemctl --user unmask pulseaudio 2>/dev/null || true
systemctl --user --now disable pipewire-pulse.service pipewire-pulse.socket 2>/dev/null || true
systemctl --user mask pipewire-pulse.service pipewire-pulse.socket 2>/dev/null || true
systemctl --user --now enable pulseaudio.service pulseaudio.socket 2>/dev/null || true

echo "Turning on the hands-free role for phone calls..."
wpv=$(dpkg-query -W -f '${Version}' wireplumber 2>/dev/null || true)
case "$wpv" in
  0.4*|0.3*)
    mkdir -p ~/.config/wireplumber/main.lua.d ~/.config/wireplumber/bluetooth.lua.d
    { echo '-- D-Connect: PulseAudio owns the sound card; PipeWire only handles phone calls over Bluetooth'
      sed 's/^alsa_monitor\.enable()/-- alsa_monitor.enable()/' /usr/share/wireplumber/main.lua.d/90-enable-all.lua 2>/dev/null || true
    } > ~/.config/wireplumber/main.lua.d/90-enable-all.lua
    cat > ~/.config/wireplumber/bluetooth.lua.d/90-enable-all.lua <<'EOF'
-- D-Connect: WirePlumber only takes the phone's hands-free call link (HFP, this PC = hands-free
-- unit). PulseAudio keeps the sound card, earbuds and A2DP; D-Connect bridges calls into PulseAudio.
bluez_monitor.properties["bluez5.headset-roles"] = "[ hfp_hf ]"
bluez_monitor.properties["bluez5.hfphsp-backend"] = "native"
bluez_monitor.enable()
EOF
    ;;
  *)
    mkdir -p ~/.config/wireplumber/wireplumber.conf.d
    cat > ~/.config/wireplumber/wireplumber.conf.d/51-dconnect-hfp.conf <<'EOF'
# D-Connect: PipeWire only handles the phone's hands-free call link; PulseAudio keeps the rest
wireplumber.profiles = { main = { monitor.alsa = disabled } }
monitor.bluez.properties = {
  bluez5.roles = [ hfp_hf ]
  bluez5.hfphsp-backend = "native"
}
EOF
    ;;
esac

# WirePlumber starts after PulseAudio, so earbuds keep going to PulseAudio
mkdir -p ~/.config/systemd/user/wireplumber.service.d
printf '[Unit]\n# D-Connect: PulseAudio first (earbuds), WirePlumber only for phone calls\nAfter=pulseaudio.service pulseaudio.socket\nWants=pulseaudio.service\n' \
  > ~/.config/systemd/user/wireplumber.service.d/dconnect-order.conf

# PulseAudio never auto-plays a phone's own audio through the laptop
if [ ! -e ~/.config/pulse/default.pa ]; then
  mkdir -p ~/.config/pulse
  cat > ~/.config/pulse/default.pa <<'EOF'
# Your normal PulseAudio setup...
.include /etc/pulse/default.pa

# D-Connect: never auto-play a phone's own audio (music/notifications, or its call audio as an
# old-style headset) through the laptop; earbuds and headsets are unaffected.
.ifexists module-bluetooth-policy.so
unload-module module-bluetooth-policy
load-module module-bluetooth-policy a2dp_source=false ag=false
.endif
EOF
fi

systemctl --user daemon-reload
systemctl --user enable --now pipewire.socket pipewire wireplumber
systemctl --user restart wireplumber
systemctl --user restart pulseaudio 2>/dev/null || true

# Remote page: the virtual touchpad/keyboard. Lets the signed-in user open /dev/uinput.
if [ ! -w /dev/uinput ]; then
  echo "Allowing the virtual touchpad/keyboard (/dev/uinput)..."
  echo 'KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"' | sudo tee /etc/udev/rules.d/70-dconnect-uinput.rules >/dev/null
  sudo udevadm control --reload-rules
  sudo udevadm trigger --name-match=uinput || true
fi

echo
echo "Done. Call audio is ready, and PulseAudio stays your sound system. Go back to D-Connect."
