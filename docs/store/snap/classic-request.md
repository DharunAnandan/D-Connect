# Snap Store: classic confinement request

Post at https://forum.snapcraft.io/c/store-requests/classic-confinement/26 → **New Topic** (category **store-requests → classic-confinement**).
Sign in with the same Ubuntu One account that registered `d-connect`.

**Title**
```
Classic confinement request: d-connect
```

**Body**
```
Hello,

I'd like to request classic confinement for the snap **d-connect**.

**What it is**
D-Connect is a phone-to-PC companion (similar to Microsoft Phone Link) that links an Android phone to a Linux desktop: notifications with reply, SMS, calls, file transfer, clipboard, screen mirroring with remote control, and using the phone as a touchpad/keyboard. Source: https://github.com/DharunAnandan/D-Connect

**Why strict confinement doesn't work**
1. **Phone calls through the laptop.** The PC becomes a Bluetooth hands-free device for the phone. To route call audio, the app loads and unloads PulseAudio modules at runtime (module-loopback, module-echo-cancel, a LADSPA noise filter, module-tunnel-sink/source to PipeWire) with `pactl`, and on first setup writes WirePlumber/PulseAudio user configuration (~/.config/pulse, ~/.config/wireplumber) and a systemd user drop-in. The pulseaudio/audio-record interfaces don't allow loading modules or changing that config.
2. **Bluetooth.** It pairs with and connects to the phone's hands-free profile through BlueZ and needs the host's PipeWire/WirePlumber HFP role, not only the bluez interface's limited access.
3. **Input injection.** Using the phone as a touchpad, keyboard and presenter writes to /dev/uinput to create a virtual input device (works on Wayland and X11). There's no interface for creating uinput devices.
4. **adb.** App windows and USB mode run the host's `adb` (Android platform tools) to start the phone's screen server and set up `adb reverse` port forwarding over USB.
5. **Host tools.** It calls host tools such as `pactl`, `loginctl lock-session`, `systemctl --user`, `gdbus`, and GNOME Shell's Screencast/Screenshot D-Bus APIs for screen recording and screenshots.

If some of this can be done under strict confinement with specific interfaces, I'm happy to adjust. Please advise which parts.

No data leaves the user's phone and PC (no servers or accounts). The source is public on GitHub.

Uploaded revisions waiting for review: https://dashboard.snapcraft.io/snaps/d-connect/

Thank you!
```

## Outcome (Dec 2026)
Classic was refused; the reviewer suggested strict confinement with specific interfaces. D-Connect now ships as a
**strict** snap (see `desktop/electron-builder.yml`):
- pactl / pw-cli / pw-dump / pw-link, bluetoothctl and python3 are staged in the snap; adb is Google's platform-tools copy
- host setup for calls (apt, WirePlumber config, systemd drop-in, uinput udev rule) is `resources/linux/setup-call-audio.sh`,
  which the user runs once; Settings shows the command
- interfaces: pulseaudio, audio-record, pipewire, bluez, bluetooth-control, uinput, raw-usb, login-session-control,
  shutdown, upower-observe, network-bind. Settings → Snap permissions shows which are connected and the `snap connect` command

**Reply on the forum topic**
```
Thanks a lot for the detailed pointers! I've moved D-Connect to strict confinement: the audio tools,
bluetoothctl and adb are now shipped inside the snap, it uses the pulseaudio, audio-record, pipewire,
bluez, bluetooth-control, uinput, raw-usb, login-session-control and shutdown interfaces, and the
one-time host setup for call audio (WirePlumber config, systemd drop-in) is a script the user runs
themselves. The classic request can be closed.

Later I may ask for auto-connection of uinput / bluez / pipewire in a separate request.
```
