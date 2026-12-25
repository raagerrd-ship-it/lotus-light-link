#!/bin/sh
# Wifi-vakt: kors en gang, 60 s efter start (lotus-wifi-vakt.timer).
# Gor inget om wlan0 finns. Bakgrund: 2026-12-25 05:00 misslyckades laddningen
# till wifi-chippet ("Downloaded RAM image is corrupted") och Pi:n stod utan
# nat till nasta strombrytning.
# Saknas wlan0: 1) bind om wifi-chippets SDIO-styrenhet och ladda om drivrutinen,
# 2) annars EN omstart. Markoren hindrar en omstartsslinga och tas bort nar wifi finns.
set -u
NET=${NET:-/sys/class/net/wlan0}
DRV=${DRV:-/sys/bus/platform/drivers/mmc-bcm2835}
DEV=3f300000.mmcnr
MARK=${MARK:-/var/lib/lotus-wifi-vakt.omstart}

if [ -e "$NET" ]; then
    echo "wifi-vakt: wlan0 finns, inget att gora"
    rm -f "$MARK"
    exit 0
fi

echo "wifi-vakt: wlan0 saknas, laddar om wifi"
modprobe -r brcmfmac_wcc brcmfmac
[ -e "$DRV/$DEV" ] && echo "$DEV" > "$DRV/unbind"
sleep 2
echo "$DEV" > "$DRV/bind"
sleep 2
modprobe brcmfmac

i=0
while [ $i -lt 20 ]; do
    if [ -e "$NET" ]; then
        echo "wifi-vakt: wlan0 tillbaka efter omladdning"
        rm -f "$MARK"
        exit 0
    fi
    sleep 1
    i=$((i + 1))
done

if [ -e "$MARK" ]; then
    echo "wifi-vakt: wlan0 saknas aven efter en omstart, ger upp" >&2
    exit 1
fi
if ! touch "$MARK"; then
    echo "wifi-vakt: kan inte skriva markoren, startar inte om" >&2
    exit 1
fi
sync
echo "wifi-vakt: omladdning hjalpte inte, startar om en gang"
systemctl reboot
