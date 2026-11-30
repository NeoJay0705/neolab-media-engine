#!/bin/sh
# Regenerates the E-RTMP / codec-config test fixtures (design P9 V2) with FFmpeg 6.1: two flat-gray frames per clip, FLV.
# H.264 comes out as codec id 7, HEVC and AV1 with the enhanced header (FFmpeg 6.1 FLV muxer). libaom (used for the 4:4:4 clip)
# writes an av1C without the sequence header OBU; the test builds the record from the first temporal unit. Each file is < 50 KB.
# Usage: sh test/fixtures/gen.sh   (from the repository root)
set -e
cd "$(dirname "$0")"
src() { echo "color=c=gray:size=$1:rate=10"; }
x264() { ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(src "$1")" -frames:v 2 -c:v libx264 -preset ultrafast -g 2 -pix_fmt "$2" $3 -f flv "$4"; }
x265() { ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(src "$1")" -frames:v 2 -c:v libx265 -preset ultrafast -x265-params "keyint=2:log-level=error" -pix_fmt "$2" $3 -f flv "$4"; }
aom() { ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(src "$1")" -frames:v 2 -c:v libaom-av1 -cpu-used 8 -g 2 -pix_fmt "$2" $3 -f flv "$4"; }
svt() { ffmpeg -nostats -hide_banner -loglevel error -y -f lavfi -i "$(src "$1")" -frames:v 2 -c:v libsvtav1 -svtav1-params "log=0" -g 2 -pix_fmt "$2" $3 -f flv "$4"; }

x264 1920x1080 yuv420p "" h264_8_1080p.flv
x264 854x480 yuv420p "" h264_8_854x480.flv
x264 640x360 yuv420p10le "" h264_10_360p.flv
x264 640x360 yuv422p10le "" h264_422_10_360p.flv
x264 640x360 yuv420p10le "-color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc" h264_pq.flv
x264 640x360 yuv420p10le "-color_trc arib-std-b67 -color_primaries bt2020 -colorspace bt2020nc" h264_hlg.flv
x264 640x360 yuv420p "-color_trc bt709 -color_primaries bt709 -colorspace bt709" h264_bt709.flv

x265 1920x1080 yuv420p "" hevc_8_1080p.flv
# VUI with an extended sample aspect ratio, many reference picture sets (B-pyramid, 5 references): exercises the SPS walk.
ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc=size=640x360:rate=10" -frames:v 12 -vf setsar=32:27 -c:v libx265 -preset medium -x265-params "keyint=12:bframes=8:ref=5:log-level=error" -pix_fmt yuv420p -color_trc bt709 -color_primaries bt709 -colorspace bt709 -f flv hevc_sar_gop_bt709.flv
ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc=size=640x360:rate=10" -frames:v 12 -vf setsar=32:27 -c:v libx265 -preset medium -x265-params "keyint=12:bframes=8:ref=5:log-level=error" -pix_fmt yuv420p10le -color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc -f flv hevc_sar_gop_pq.flv
x265 3840x2160 yuv420p "" hevc_8_2160p.flv
x265 854x480 yuv420p10le "" hevc_10_480p.flv
x265 640x360 yuv422p10le "" hevc_422_10_360p.flv
x265 640x360 yuv420p10le "-color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc" hevc_pq.flv
x265 640x360 yuv420p10le "-color_trc arib-std-b67 -color_primaries bt2020 -colorspace bt2020nc" hevc_hlg.flv
x265 640x360 yuv420p "-color_trc bt709 -color_primaries bt709 -colorspace bt709" hevc_bt709.flv

svt 1920x1080 yuv420p "" av1_8_1080p.flv
svt 640x360 yuv420p10le "" av1_10_360p.flv
svt 3840x2160 yuv420p "" av1_8_2160p.flv
aom 640x360 yuv444p "" av1_444_360p.flv
svt 640x360 yuv420p10le "-color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc" av1_pq.flv
svt 640x360 yuv420p10le "-color_trc arib-std-b67 -color_primaries bt2020 -colorspace bt2020nc" av1_hlg.flv
svt 640x360 yuv420p "-color_trc bt709 -color_primaries bt709 -colorspace bt709" av1_bt709.flv

# Extended sample aspect ratio in the VUI in front of the colour description.
x264 640x360 yuv420p10le "-vf setsar=32:27 -color_trc smpte2084 -color_primaries bt2020 -colorspace bt2020nc" h264_sar_pq.flv
x264 640x360 yuv420p "-vf setsar=32:27 -color_trc bt709 -color_primaries bt709 -colorspace bt709" h264_sar_bt709.flv
