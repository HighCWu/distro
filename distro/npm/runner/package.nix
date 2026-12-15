{
  bytes,
  busybox,
  pkgs,
  lib,
  kernel,
  linux-guest,
  node-workspace,
  image,
  rootfs,
  vm-test,
}:

let
  lifecycle-rootfs = vm-test.installedDisk {
    name = "linux-runner-lifecycle";
    format = "ext4";
    init = ../../guest-tests/lifecycle-init.sh;
    contents = [ busybox ];
  };

  console-rootfs = vm-test.installedDisk {
    name = "linux-runner-console";
    init = ../../runner/console-init.sh;
    contents = [ busybox ];
  };

  app = pkgs.stdenvNoCC.mkDerivation {
    pname = "runner-app";
    version = "0.0.0";
    src = ../../..;
    env.CI = "true";
    pnpmDeps = node-workspace.deps;
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.pnpmConfigHook
      node-workspace.pnpm
    ];

    buildPhase = ''
      runHook preBuild

      cp ${kernel}/vmlinux.wasm packages/kernel/vmlinux.wasm
      cp -r ${kernel}/dist packages/kernel/dist
      cp -r ${bytes}/dist packages/bytes/dist
      rm packages/runner/node_modules/@wasys-dev/guest
      ln -s ${linux-guest.package} packages/runner/node_modules/@wasys-dev/guest
      pnpm --filter=@wasys-dev/linux-runner check

      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall

      mkdir -p $out/node_modules/@wasys-dev/bytes
      cp packages/runner/src/run.ts $out/run.ts
      cp packages/runner/src/disk-worker.ts $out/disk-worker.ts
      cp packages/runner/src/disk-storage.ts $out/disk-storage.ts
      cp packages/runner/src/http-disk-storage.ts $out/http-disk-storage.ts
      cp packages/runner/src/shares.ts $out/shares.ts
      cp packages/runner/package.json $out/package.json
      cp -RL ${bytes}/. $out/node_modules/@wasys-dev/bytes/
      cp -RL packages/runner/node_modules/@wasys-dev/kernel $out/node_modules/@wasys-dev/kernel
      mkdir $out/node_modules/@wasys-dev/guest
      cp ${linux-guest.package}/package.json $out/node_modules/@wasys-dev/guest/package.json
      cp -r ${linux-guest.package}/dist $out/node_modules/@wasys-dev/guest/dist

      runHook postInstall
    '';
  };

  package = pkgs.writeShellScriptBin "wasm-linux-runner" ''
    has_disk=0
    for arg in "$@"; do
      case "$arg" in
        --disk | --disk=* | --disk-ro | --disk-ro=*) has_disk=1 ;;
      esac
    done

    disk_args=()
    if [ "$has_disk" -eq 0 ]; then
      disk_args=(--disk ${rootfs})
    fi

    exec ${lib.getExe pkgs.nodejs} ${app}/run.ts \
      "''${disk_args[@]}" "$@"
  '';

  integration = pkgs.stdenvNoCC.mkDerivation {
    pname = "linux-runner-integration-test";
    version = "0.0.0";
    passthru.ci.heavy = true;
    src = ../../..;
    env.CI = "true";
    pnpmDeps = node-workspace.deps;
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.pnpmConfigHook
      node-workspace.pnpm
    ];

    buildPhase = ''
      runHook preBuild

      cp ${kernel}/vmlinux.wasm packages/kernel/vmlinux.wasm
      cp -r ${kernel}/dist packages/kernel/dist
      cp -r ${bytes}/dist packages/bytes/dist
      rm packages/runner/node_modules/@wasys-dev/guest
      ln -s ${linux-guest.package} packages/runner/node_modules/@wasys-dev/guest
      pnpm --filter=@wasys-dev/linux-runner check
      LINUX_RUNNER_TEST_RUNNER=${package}/bin/wasm-linux-runner \
        LINUX_RUNNER_TEST_BOOT_INITRAMFS=${image.bootInitramfs} \
        LINUX_RUNNER_TEST_CONSOLE_DISK=${console-rootfs} \
        LINUX_RUNNER_TEST_LIFECYCLE_DISK=${lifecycle-rootfs} \
        LINUX_RUNNER_TEST_ROOT_DISK=${rootfs} \
        timeout --kill-after=5 300 pnpm --filter=@wasys-dev/linux-runner test

      runHook postBuild
    '';

    installPhase = ''
      mkdir $out
    '';
  };
in
package
// {
  checks.tests = integration;
}
