[ "$CONFIGURATION" = Release ] || exit 0
[ "$DUCKPANEL_UPLOAD_SYMBOLS" != false ] || exit 0
if [ -z "$DUCKPANEL_UPLOAD_TOKEN" ]; then
  echo "duckpanel: skipping symbols (no upload token)"
elif [ -d "$DWARF_DSYM_FOLDER_PATH" ]; then
  npx --no-install duckpanel symbols upload "$DWARF_DSYM_FOLDER_PATH" 2>/dev/null ||
    echo "duckpanel: symbol upload failed or CLI unavailable"
fi
exit 0
