# pytest configuration for fixtures/: never collect the "._*" AppleDouble files that
# macOS writes next to every file on this exFAT volume.
collect_ignore_glob = ["._*"]
