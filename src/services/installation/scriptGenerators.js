const { resolveMinioAppPath } = require('./minioService');

/**
 * Generate binary check snippet for MinIO client (avoids GNU Midnight Commander collision)
 */
function generateMinioClientResolutionSnippet() {
  return `
if [ -x "/usr/local/bin/mc" ] && /usr/local/bin/mc --version 2>&1 | grep -qi "minio"; then
  MC_CMD="/usr/local/bin/mc"
elif command -v mcli >/dev/null 2>&1; then
  MC_CMD="mcli"
elif command -v minio-client >/dev/null 2>&1; then
  MC_CMD="minio-client"
elif command -v mc >/dev/null 2>&1 && mc --version 2>&1 | grep -qi "minio"; then
  MC_CMD="mc"
else
  MC_CMD="mc"
fi
`;
}

/**
 * Shell variable that is set to 1 when the MinIO download of app #idx failed
 */
function getDownloadFailVar(idx) {
  return `DL_FAIL_${idx}`;
}

/**
 * Quote a value for safe use as a single bash word
 */
function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Download tuning for slow / flaky POD connections */
const DL_MAX_ATTEMPTS = 10;

/**
 * Bash helpers used by the batch download stage:
 *  - dl_verify: file complete? (size, plus MD5 when the ETag is a plain MD5)
 *  - dl_object: download one object with resume (curl -C - on a presigned URL
 *    made on the POD by `mc share download`), retries with backoff, and a
 *    fallback to `mc cp` when curl or mc share is unavailable.
 */
function generateDownloadHelpers() {
  return `
DL_MAX_ATTEMPTS=${DL_MAX_ATTEMPTS}
if command -v curl >/dev/null 2>&1; then DL_HAS_CURL=1; else DL_HAS_CURL=0; echo "  [INFO] curl tidak tersedia: memakai $MC_CMD cp (tanpa resume)"; fi
if command -v md5sum >/dev/null 2>&1; then DL_HAS_MD5=1; else DL_HAS_MD5=0; fi

# Always prints an integer (0 when the file is missing) so $(( )) never sees an empty operand
dl_size() {
  local n=""
  if [ -f "$1" ]; then n=$(stat -c %s "$1" 2>/dev/null || wc -c < "$1" 2>/dev/null | tr -d ' '); fi
  case "$n" in ''|*[!0-9]*) echo 0 ;; *) echo "$n" ;; esac
}

# return 0 = complete & valid, 1 = missing/incomplete, 2 = complete but checksum mismatch
dl_verify() {
  [ -f "$1" ] || return 1
  [ "$(dl_size "$1")" = "$2" ] || return 1
  if [ "$DL_HAS_MD5" = 1 ] && echo "$3" | grep -Eq '^[0-9a-f]{32}$'; then
    [ "$(md5sum "$1" | cut -d' ' -f1)" = "$3" ] || return 2
  fi
  return 0
}

# dl_object <object key> <destination> <size> <etag> <label>
dl_object() {
  local key="$1" dest="$2" size="$3" etag="$4" label="$5" attempt=1 rc=1 url="" cur=0 wait_s=0 v=0
  mkdir -p "$(dirname "$dest")"
  if dl_verify "$dest" "$size" "$etag"; then
    echo "  [CACHE] $label sudah lengkap di POD, download dilewati"
    return 0
  fi
  while [ "$attempt" -le "$DL_MAX_ATTEMPTS" ]; do
    if [ -f "$dest" ]; then
      cur=$(dl_size "$dest")
      # A file that is already full size but failed verification cannot be resumed
      if [ "$cur" -ge "$size" ]; then rm -f "$dest"; cur=0; fi
    else
      cur=0
    fi
    url=""
    if [ "$DL_HAS_CURL" = 1 ]; then
      url=$($MC_CMD share download --expire 12h --json "minio-deploy/deploybox/$key" 2>/dev/null | grep -o '"share":"[^"]*"' | head -n 1 | cut -d'"' -f4 | sed 's/\\\\u0026/\\&/g')
    fi
    if [ -n "$url" ]; then
      echo "  [DL] $label: percobaan $attempt/$DL_MAX_ATTEMPTS (lanjut dari $(( cur / 1024 / 1024 )) MB)"
      curl -fsSL --connect-timeout 20 --speed-limit 1024 --speed-time 60 -C - -o "$dest" "$url"
      rc=$?
    else
      echo "  [DL] $label: percobaan $attempt/$DL_MAX_ATTEMPTS via $MC_CMD cp (tanpa resume)"
      rm -f "$dest"
      $MC_CMD cp --disable-multipart "minio-deploy/deploybox/$key" "$dest" >/dev/null 2>&1
      rc=$?
    fi
    if [ "$rc" -eq 0 ]; then
      dl_verify "$dest" "$size" "$etag"; v=$?
      if [ "$v" -eq 0 ]; then echo "  ✔ $label selesai"; return 0; fi
      if [ "$v" -eq 2 ]; then echo "  ⚠️ $label: MD5 tidak cocok, file diunduh ulang"; rm -f "$dest"; fi
    else
      echo "  ⚠️ $label: terputus (kode $rc), $(( $(dl_size "$dest") / 1024 / 1024 )) MB tersimpan"
    fi
    wait_s=$(( attempt * 10 )); [ "$wait_s" -gt 60 ] && wait_s=60
    attempt=$(( attempt + 1 ))
    [ "$attempt" -le "$DL_MAX_ATTEMPTS" ] && { echo "  ... mencoba lagi dalam \${wait_s} detik"; sleep "$wait_s"; }
  done
  echo "  ❌ $label gagal setelah $DL_MAX_ATTEMPTS percobaan"
  return 1
}

# dl_legacy <minio path> <label>: whole-folder copy when no file list is available
dl_legacy() {
  local src="$1" label="$2" attempt=1
  while [ "$attempt" -le "$DL_MAX_ATTEMPTS" ]; do
    echo "  [DL] $label: percobaan $attempt/$DL_MAX_ATTEMPTS via $MC_CMD cp"
    if $MC_CMD cp $3 "$src" ./ >/dev/null 2>&1; then echo "  ✔ $label selesai"; return 0; fi
    sleep $(( attempt * 10 > 60 ? 60 : attempt * 10 ))
    attempt=$(( attempt + 1 ))
  done
  echo "  ❌ $label gagal setelah $DL_MAX_ATTEMPTS percobaan"
  return 1
}
`;
}

/**
 * Generate the batch download stage.
 * Downloads run one after another (all apps in parallel split a weak link and
 * tend to fail together), resume where they stopped, and reuse files that are
 * already complete on the POD.
 *
 * @param {Array<{files: Array<{key,rel,size,etag}>, totalBytes: number}|null>} manifests
 *        per-app file list from MinIO (index matches appConfigs); null = legacy mc cp
 */
function generateBatchDownloadScript(serverName, appConfigs, environment, manifests = []) {
  let downloadScript = `echo "[JENKINS_STAGE:1:START:${serverName}]"\necho "=== [STAGE 1/5] MinIO Download (berurutan, resume & retry) ==="\n`;
  downloadScript += generateMinioClientResolutionSnippet();
  downloadScript += generateDownloadHelpers();

  // Remove old version folders, but keep every version this batch needs
  // (they are the cache for resuming / re-running the deployment).
  const keepByDir = new Map();
  appConfigs.forEach(cfg => {
    const isDebApp = cfg.app_name === 'big-screen' || cfg.app_name === 'small-screen';
    const dir = isDebApp ? `/home/pod/workspace/Deployment/${cfg.app_name}-app` : `$HOME/${environment}`;
    if (!keepByDir.has(dir)) keepByDir.set(dir, new Set());
    keepByDir.get(dir).add(cfg.version);
  });
  keepByDir.forEach((versions, dir) => {
    const keepList = [...versions].map(shq).join(' ');
    downloadScript += `mkdir -p "${dir}"\ncd "${dir}" && for d in dev-* feature-*; do [ -e "$d" ] || continue; KEEP=0; for k in ${keepList}; do [ "$d" = "$k" ] && KEEP=1; done; [ "$KEEP" = 1 ] || rm -rf "$d"; done\n`;
  });

  downloadScript += `TOTAL_BYTES=0\nTARGET_DIRS=""\n`;
  appConfigs.forEach((cfg, idx) => {
    const minioAppPath = resolveMinioAppPath(cfg.app_name);
    const isDebApp = cfg.app_name === 'big-screen' || cfg.app_name === 'small-screen';
    const appDeployDir = isDebApp ? `/home/pod/workspace/Deployment/${cfg.app_name}-app` : `$HOME/${environment}`;
    const manifest = manifests[idx];
    if (manifest) {
      downloadScript += `TOTAL_BYTES=$(( TOTAL_BYTES + ${manifest.totalBytes} ))\n`;
    } else if (isDebApp) {
      downloadScript += `APP_SIZE=$($MC_CMD ls --json minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version}/artifact-bundle-${cfg.version}.zip 2>/dev/null | grep -o '"size":[0-9]*' | cut -d: -f2 | head -n 1)\nif [ -n "$APP_SIZE" ]; then TOTAL_BYTES=$(( TOTAL_BYTES + APP_SIZE )); fi\n`;
    } else {
      downloadScript += `APP_SIZE=$($MC_CMD ls --recursive --json minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version} 2>/dev/null | grep -o '"size":[0-9]*' | cut -d: -f2 | awk '{s+=$1} END {print s}')\nif [ -n "$APP_SIZE" ]; then TOTAL_BYTES=$(( TOTAL_BYTES + APP_SIZE )); fi\n`;
    }
    downloadScript += `TARGET_DIRS="$TARGET_DIRS \\"${appDeployDir}/${cfg.version}\\""\n`;
  });

  // Background monitor to print MB downloaded as a progress indicator in the logs
  downloadScript += `
TOT_MB=$(( TOTAL_BYTES / 1024 / 1024 ))
if [ "$TOT_MB" -eq 0 ]; then TOT_MB=1; fi
echo "  [INFO] Total artefak ~ \${TOT_MB} MB"
(
  while true; do
    sleep 10
    CURRENT_SIZE=$(eval du -sb $TARGET_DIRS 2>/dev/null | awk '{s+=$1} END {print s}')
    if [ -n "$CURRENT_SIZE" ] && [ "$CURRENT_SIZE" -gt 0 ]; then
      CUR_MB=$(( CURRENT_SIZE / 1024 / 1024 ))
      PCT=$(( CUR_MB * 100 / TOT_MB ))
      if [ $PCT -gt 100 ]; then PCT=100; fi
      echo "  [PROGRESS] Total Terunduh: \${CUR_MB} MB / \${TOT_MB} MB (\${PCT}%)"
    fi
  done
) &
MONITOR_PID=$!
DL_FAILED_APPS=""
`;

  appConfigs.forEach((cfg, idx) => {
    const failVar = getDownloadFailVar(idx);
    const minioAppPath = resolveMinioAppPath(cfg.app_name);
    const isDebApp = cfg.app_name === 'big-screen' || cfg.app_name === 'small-screen';
    const appDeployDir = isDebApp ? `/home/pod/workspace/Deployment/${cfg.app_name}-app` : `$HOME/${environment}`;
    const manifest = manifests[idx];
    downloadScript += `\n${failVar}=0\necho "  >>> [${idx + 1}/${appConfigs.length}] ${cfg.app_name} (${cfg.version})"\nmkdir -p "${appDeployDir}/${cfg.version}"\n`;
    if (manifest) {
      manifest.files.forEach(f => {
        downloadScript += `dl_object ${shq(f.key)} "${appDeployDir}/${cfg.version}/"${shq(f.rel)} ${f.size} ${shq(f.etag)} ${shq(`${cfg.app_name}/${f.rel}`)} || ${failVar}=1\n`;
      });
    } else if (isDebApp) {
      downloadScript += `cd "${appDeployDir}/${cfg.version}" && dl_legacy "minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version}/artifact-bundle-${cfg.version}.zip" "${cfg.app_name}" --disable-multipart || ${failVar}=1\n`;
    } else {
      downloadScript += `cd "${appDeployDir}" && dl_legacy "minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version}" "${cfg.app_name}" --recursive || ${failVar}=1\n`;
    }
    downloadScript += `if [ "$${failVar}" = 1 ]; then DL_FAILED_APPS="$DL_FAILED_APPS ${cfg.app_name}"; echo "  ❌ Download ${cfg.app_name} (${cfg.version}) GAGAL"; fi\n`;
  });

  downloadScript += `kill $MONITOR_PID 2>/dev/null || true
if [ -z "$DL_FAILED_APPS" ]; then
  echo "✔ [STAGE 1/5 SELESAI] All MinIO artifacts downloaded successfully!"
  echo "[JENKINS_STAGE:1:END:${serverName}]"
else
  echo "❌ [STAGE 1/5] Download gagal untuk:$DL_FAILED_APPS (aplikasi tersebut tidak akan dideploy)"
  echo "[JENKINS_STAGE:1:FAIL:${serverName}]"
fi

`;
  return downloadScript;
}

/**
 * Generate Debian Package deployment snippet (.deb for small-screen & big-screen)
 */
function generateDebDeploymentSnippet(serverName, cfg, installLog) {
  return `
echo "[STAGE 2/5] Meng-unzip arsip artefak bundle (${cfg.app_name})..." | tee -a "$INSTALL_LOG"
ZIP_FILE=$(ls artifact-bundle-*.zip 2>/dev/null | head -n 1)
if [ -z "$ZIP_FILE" ]; then
  ZIP_FILE=$(find . -maxdepth 2 -name "artifact-bundle-*.zip" -o -name "*.zip" 2>/dev/null | head -n 1)
fi
if [ -n "$ZIP_FILE" ]; then
  unzip -o "$ZIP_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
DEB_FILE=$(ls *.deb 2>/dev/null | head -n 1)
if [ -z "$DEB_FILE" ]; then
  DEB_FILE=$(find . -maxdepth 2 -name "*.deb" 2>/dev/null | head -n 1)
fi
PKG_NAME="${cfg.app_name}"

if [ -n "$DEB_FILE" ]; then
  DETECTED_PKG=$(dpkg -I "$DEB_FILE" 2>/dev/null | grep "Package:" | cut -d: -f2 | tr -d '[:space:]')
  if [ -n "$DETECTED_PKG" ]; then PKG_NAME="$DETECTED_PKG"; fi
  echo "Paket Debian terverifikasi: $DEB_FILE (Nama paket: $PKG_NAME)" | tee -a "$INSTALL_LOG"
  dpkg -I "$DEB_FILE" 2>&1 | tee -a "$INSTALL_LOG" || true
fi

if [ -z "$DEB_FILE" ]; then
  # Stop here: removing the installed package without a replacement would leave the screen app missing
  echo "❌ Paket Debian (.deb) tidak ditemukan! Versi lama TIDAK dihapus." | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:2:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
else
NEW_DEB_VER=$(dpkg-deb -f "$DEB_FILE" Version 2>/dev/null || echo "")
echo "[JENKINS_STAGE:2:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:3:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 3/5] Menghapus versi lama paket \$PKG_NAME dari sistem host OS..." | tee -a "$INSTALL_LOG"

# 1. Hentikan proses aplikasi yang sedang berjalan secara aman (tanpa menghentikan shell SSH deployment)
echo "Menghentikan proses $PKG_NAME yang sedang aktif di Host OS..." | tee -a "$INSTALL_LOG"
sudo systemctl stop "$PKG_NAME" 2>/dev/null || true
sudo systemctl stop "${cfg.app_name}" 2>/dev/null || true

# Gunakan kill exact binary name / /usr/bin/$PKG_NAME
EXACT_PIDS=$(pgrep -x "$PKG_NAME" 2>/dev/null || pgrep -x "${cfg.app_name}" 2>/dev/null || pgrep -f "^/usr/bin/$PKG_NAME" 2>/dev/null || true)
if [ -n "$EXACT_PIDS" ]; then
  echo "Menghentikan PID aktif: $EXACT_PIDS..." | tee -a "$INSTALL_LOG"
  sudo kill -9 $EXACT_PIDS 2>/dev/null || true
fi

# 2. Periksa & hapus paket terpasang sebelumnya via dpkg
TARGET_PKGS=("\$PKG_NAME" "${cfg.app_name}" "${cfg.app_name}-app")
for P in "\${TARGET_PKGS[@]}"; do
  if dpkg -l | grep -q "^ii.*$P"; then
    CURR_VER=$(dpkg-query -W -f='\${Version}' $P 2>/dev/null || echo "unknown")
    echo "📦 Versi terpasang ditemukan: $P (versi $CURR_VER). Menghapus paket..." | tee -a "$INSTALL_LOG"
    sudo dpkg -r $P 2>&1 | tee -a "$INSTALL_LOG" || sudo dpkg --purge $P 2>&1 | tee -a "$INSTALL_LOG" || true
    if dpkg -l | grep -q "^ii.*$P"; then
      echo "⚠️ Mencoba force purge untuk $P..." | tee -a "$INSTALL_LOG"
      sudo dpkg --purge --force-all $P 2>&1 | tee -a "$INSTALL_LOG" || true
    fi
  fi
done

# 3. Bersihkan file sisa di direktori sistem /usr
echo "Membersihkan file sisa di direktori sistem..." | tee -a "$INSTALL_LOG"
sudo find /usr -name "*${cfg.app_name}*" -type f 2>/dev/null | head -10 2>&1 | tee -a "$INSTALL_LOG" || true
echo "✔ Pembersihan versi lama selesai." | tee -a "$INSTALL_LOG"
echo "[JENKINS_STAGE:3:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:4:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 4/5] Meng-install paket Debian baru (\$PKG_NAME)..." | tee -a "$INSTALL_LOG"
sudo dpkg -i "$DEB_FILE" 2>&1 | tee -a "$INSTALL_LOG" || (sudo apt-get update && sudo apt-get install -f -y 2>&1 | tee -a "$INSTALL_LOG")
echo "[JENKINS_STAGE:4:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:5:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 5/5] Memverifikasi status instalasi Host OS (\$PKG_NAME)..." | tee -a "$INSTALL_LOG"
dpkg -l | grep "^ii.*\$PKG_NAME" 2>&1 | tee -a "$INSTALL_LOG" || true
INSTALLED_VER=$(dpkg-query -W -f='\${Version}' \$PKG_NAME 2>/dev/null || echo "NOT_FOUND")

# Success only when the installed version is the one inside the new .deb
if [ "$INSTALLED_VER" != "NOT_FOUND" ] && { [ -z "$NEW_DEB_VER" ] || [ "$INSTALLED_VER" = "$NEW_DEB_VER" ]; }; then
  echo "✔ [SUCCESS] Aplikasi Host OS \$PKG_NAME (versi \${INSTALLED_VER}) berhasil terpasang di server ${serverName}!" | tee -a "$INSTALL_LOG"
  dpkg --verify \$PKG_NAME 2>&1 | tee -a "$INSTALL_LOG" || true
  echo "[JENKINS_STAGE:5:END:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_SUCCESS:${cfg.app_name}:${serverName}"
else
  echo "❌ [ERROR] Aplikasi Host OS \$PKG_NAME gagal terpasang di ${serverName}! (terpasang: \${INSTALLED_VER}, diharapkan: \${NEW_DEB_VER:-?})" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
fi
fi
echo "Log lengkap tersimpan di server: $INSTALL_LOG"
`;
}

/**
 * Generate Docker deployment snippet for backend microservices
 */
function generateDockerDeploymentSnippet(serverName, cfg, envFileSnippet, prismaSnippet, installLog) {
  return `
echo "[STAGE 2/5] Meng-unzip arsip artefak (${cfg.app_name})..."
ZIP_FILE=$(ls artifact-bundle-*.zip 2>/dev/null | head -n 1)
if [ -z "$ZIP_FILE" ]; then
  ZIP_FILE=$(find . -maxdepth 2 -name "artifact-bundle-*.zip" -o -name "*.zip" 2>/dev/null | head -n 1)
fi
if [ -n "$ZIP_FILE" ]; then
  echo "Meng-unzip artefak bundle: $ZIP_FILE..." | tee -a "$INSTALL_LOG"
  unzip -o "$ZIP_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
echo "[JENKINS_STAGE:2:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:3:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 3/5] Meng-inject file .env & Prisma Migration (${cfg.app_name})..."
${envFileSnippet}
${prismaSnippet}
echo "[JENKINS_STAGE:3:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:4:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 4/5] Memuat Docker Image tarball & Pre-creating Host Volume Directories (${cfg.app_name})..."

mkdir -p /home/pod/Documents/tokens /home/pod/videos /home/pod/images /home/pod/sounds /home/pod/logs /home/pod/flow-editor ./routes/others ./logs 2>/dev/null || true
chmod -R 777 /home/pod/Documents/tokens /home/pod/videos /home/pod/images /home/pod/sounds /home/pod/logs /home/pod/flow-editor . 2>/dev/null || true
sudo chmod -R 777 . 2>/dev/null || true

COMPOSE_FILE=$(ls docker-compose.yaml docker-compose.yml docker-compose.prod.yaml docker-compose.prod.yml compose.yaml compose.yml 2>/dev/null | head -n 1)
if [ -z "$COMPOSE_FILE" ]; then
  COMPOSE_FILE=$(find . -maxdepth 2 -name "docker-compose*.y*ml" -o -name "compose*.y*ml" 2>/dev/null | head -n 1)
fi

if [ -z "$COMPOSE_FILE" ]; then
  # Without a compose file the new version cannot be started, so keep the running container untouched
  echo "❌ File docker-compose tidak ditemukan di $(pwd). Kontainer lama TIDAK dihentikan." | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:4:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
else
  echo "Menghentikan service via compose: $COMPOSE_FILE..." | tee -a "$INSTALL_LOG"
  docker compose -f "$COMPOSE_FILE" down 2>&1 | tee -a "$INSTALL_LOG" || docker-compose -f "$COMPOSE_FILE" down 2>&1 | tee -a "$INSTALL_LOG" || true
docker stop ${cfg.app_name} 2>/dev/null || true
docker rm -f ${cfg.app_name} ${cfg.app_name}-1 dev-${cfg.app_name} dev-${cfg.app_name}-1 2>/dev/null || true
docker image prune -f 2>/dev/null || true

IMAGE_FILE=$(ls image-*.tar.gz 2>/dev/null | head -n 1)
if [ -z "$IMAGE_FILE" ]; then
  IMAGE_FILE=$(find . -maxdepth 2 -name "image-*.tar.gz" -o -name "*.tar.gz" 2>/dev/null | head -n 1)
fi

if [ -n "$IMAGE_FILE" ]; then
  echo "  [docker load] Loading Docker Image from $IMAGE_FILE..." | tee -a "$INSTALL_LOG"
  docker load < "$IMAGE_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
echo "[JENKINS_STAGE:4:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:5:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 5/5] Menjalankan Docker Compose Up (${cfg.app_name})..."
# Pre-create internal directory as root to prevent EACCES on non-root container users
mkdir -p ./routes/others ./logs 2>/dev/null || true
chmod -R 777 . 2>/dev/null || true
docker compose -f "$COMPOSE_FILE" run --rm -u 0 "${cfg.app_name}" sh -c "mkdir -p /app/routes/others /app/logs && chmod -R 777 /app 2>/dev/null || true" 2>/dev/null || docker-compose -f "$COMPOSE_FILE" run --rm -u 0 "${cfg.app_name}" sh -c "mkdir -p /app/routes/others /app/logs && chmod -R 777 /app 2>/dev/null || true" 2>/dev/null || true

echo "Menjalankan Docker Compose Up ($COMPOSE_FILE)..." | tee -a "$INSTALL_LOG"
docker compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans 2>&1 | tee -a "$INSTALL_LOG" || docker-compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans 2>&1 | tee -a "$INSTALL_LOG"

echo "Menunggu inisialisasi kontainer 5 detik..."
sleep 5

# Find the container of THIS service: compose service first, then exact container names
# (a plain "grep -i <app>" also matched other containers whose name merely contains it)
CID=$(docker compose -f "$COMPOSE_FILE" ps -a -q "${cfg.app_name}" 2>/dev/null | head -n 1)
if [ -z "$CID" ]; then
  CID=$(docker-compose -f "$COMPOSE_FILE" ps -q "${cfg.app_name}" 2>/dev/null | head -n 1)
fi
if [ -z "$CID" ]; then
  CID=$(docker ps -a --format '{{.ID}} {{.Names}}' | awk -v a="${cfg.app_name}" '$2==a || $2==a"-1" || $2=="dev-"a || $2=="dev-"a"-1" || $2 ~ ("[-_]" a "[-_]1$") {print $1; exit}')
fi
C_STATE="not-found"
C_RESTARTS=0
if [ -n "$CID" ]; then
  C_STATE=$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null || echo "unknown")
  C_RESTARTS=$(docker inspect -f '{{.RestartCount}}' "$CID" 2>/dev/null || echo 0)
fi

# Success = running and not crash-looping. An "Exited" container is a failure.
if [ "$C_STATE" = "running" ] && [ "\${C_RESTARTS:-0}" -eq 0 ]; then
  echo "✔ [SUCCESS] Kontainer ${cfg.app_name} berjalan (running) di server ${serverName}!" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:END:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_SUCCESS:${cfg.app_name}:${serverName}"
else
  echo "❌ [ERROR] Kontainer ${cfg.app_name} tidak berjalan normal (status: $C_STATE, restart: $C_RESTARTS)" | tee -a "$INSTALL_LOG"
  echo "--- DIAGNOSTIK DOCKER COMPOSE PS (${cfg.app_name}) ---" | tee -a "$INSTALL_LOG"
  docker compose -f "$COMPOSE_FILE" ps -a 2>&1 | tee -a "$INSTALL_LOG" || true
  if [ -n "$CID" ]; then
    echo "--- DIAGNOSTIK DOCKER LOGS (${cfg.app_name}) ---" | tee -a "$INSTALL_LOG"
    docker logs --tail 30 "$CID" 2>&1 | tee -a "$INSTALL_LOG" || true
  fi
  echo "--------------------------------------------------" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
fi
fi
echo "Log lengkap tersimpan di server: $INSTALL_LOG"
`;
}

module.exports = {
  getDownloadFailVar,
  shq,
  generateMinioClientResolutionSnippet,
  generateBatchDownloadScript,
  generateDebDeploymentSnippet,
  generateDockerDeploymentSnippet
};
