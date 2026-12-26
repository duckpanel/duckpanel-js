[ "$CONFIGURATION" = Release ] || exit 0
if [ -z "$DUCKPANEL_UPLOAD_TOKEN" ]; then
  echo "duckpanel: skipping release and symbols (no upload token)"
  exit 0
fi

register_release() {
  status=0
  output=$(
    exec 2>&1
    cd "$SRCROOT/.." && npx --no-install duckpanel releases new "$@"
  ) || status=$?
  case "$output" in
    "duckpanel releases new:"*)
      line=${output%%'
'*}
      while [ "${line#*"$DUCKPANEL_UPLOAD_TOKEN"}" != "$line" ]; do
        printf '%s' "${line%%"$DUCKPANEL_UPLOAD_TOKEN"*}" '[redacted]'
        line=${line#*"$DUCKPANEL_UPLOAD_TOKEN"}
      done
      printf '%s
' "$line"
      ;;
    *)
      if [ "$status" != 0 ]; then
        echo "duckpanel: release not registered (CLI unavailable)"
      fi
      ;;
  esac
}

if [ -n "$DUCKPANEL_RELEASE" ]; then
  register_release
else
  plist="$TARGET_BUILD_DIR/$INFOPLIST_PATH"
  if [ -f "$plist" ] && /usr/bin/plutil -lint -- "$plist" >/dev/null 2>&1; then
    version=$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - -- "$plist" 2>/dev/null) || version=
    build=$(/usr/bin/plutil -extract CFBundleVersion raw -o - -- "$plist" 2>/dev/null) || build=
  else
    version=$MARKETING_VERSION
    build=$CURRENT_PROJECT_VERSION
  fi
  if [ -n "$version" ]; then
    register_release -- "$version${build:+ ($build)}"
  else
    echo "duckpanel: no app version, so no release was registered"
  fi
fi

if [ "$DUCKPANEL_UPLOAD_SYMBOLS" != false ] && [ -d "$DWARF_DSYM_FOLDER_PATH" ]; then
  npx --no-install duckpanel symbols upload "$DWARF_DSYM_FOLDER_PATH" 2>/dev/null ||
    echo "duckpanel: symbol upload failed or CLI unavailable"
fi
exit 0
