#!/bin/sh
# Turns voice recordings into greeting clips the screener can play.
#
#   1. Record yourself (Voice Memos works) and save the files in the "recordings" folder as:
#        screening.m4a   played to unknown callers. It must say the call is recorded and
#                        ask for their name and reason for calling.
#        voicemail.m4a   played before the voicemail tone.
#      (For another line, prefix the line's name: work-screening.m4a.)
#   2. npm run greetings
#   3. npm run deploy
#
# To go back to the spoken greeting, delete the matching .wav in public/audio and deploy.
set -e
cd "$(dirname "$0")/.."
mkdir -p public/audio
found=0
for src in recordings/*; do
  [ -f "$src" ] || continue
  name=$(basename "$src"); name="${name%.*}"
  # Phone-quality sound: one channel, 16 kHz.
  afconvert -f WAVE -d LEI16@16000 -c 1 "$src" "public/audio/$name.wav"
  echo "Made public/audio/$name.wav from $src"
  found=1
done
[ "$found" = 1 ] || echo "No recordings found. Put screening.m4a and voicemail.m4a in the recordings folder first."
