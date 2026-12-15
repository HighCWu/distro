{
  agentDisk,
  bytes,
  busybox,
  ext4Root,
  image,
  pkgs,
  rootfs,
  wrongRoot,
  kernel,
  node-workspace,
  stdenv,
  vm-test,
}:

let
  test-program =
    name: source:
    stdenv.mkDerivation {
      pname = "linux-guest-${name}";
      version = "0.0.0";
      dontUnpack = true;
      buildPhase = ''
        $CC -Wall -Wextra -Werror -Wno-error=unused-command-line-argument \
          -Wl,--fatal-warnings -o ${name} ${source}
      '';
      installPhase = ''
        mkdir -p $out/bin
        cp ${name} $out/bin/
      '';
    };
  network-test = test-program "network-test" ../../guest-tests/network-test.c;
  user-trap = test-program "user-trap" ../../guest-tests/user-trap.c;
  getdents-inode = test-program "getdents-inode" ../../guest-tests/getdents-inode.c;
  file-timestamps = test-program "file-timestamps" ../../guest-tests/file-timestamps.c;
  open-file-metadata = test-program "open-file-metadata" ../../guest-tests/open-file-metadata.c;
  file-creation-modes = test-program "file-creation-modes" ../../guest-tests/file-creation-modes.c;
  readonly-access = test-program "readonly-access" ../../guest-tests/readonly-access.c;
  external-file-metadata = test-program "external-file-metadata" ../../guest-tests/external-file-metadata.c;
  file-byte-names = test-program "file-byte-names" ../../guest-tests/file-byte-names.c;
  file-append-flags = test-program "file-append-flags" ../../guest-tests/file-append-flags.c;

  lifecycle-rootfs = vm-test.installedDisk {
    name = "linux-guest-lifecycle";
    init = ../../guest-tests/lifecycle-init.sh;
    contents = [ busybox ];
  };

  # The directory layout tests/assets.ts consumes, via LINUX_GUEST_TEST_ASSETS
  # or by building this attribute itself.
  test-assets = pkgs.linkFarm "linux-guest-test-assets" {
    "agent.img" = agentDisk;
    "rootfs.ext4" = ext4Root;
    "boot-initramfs.cpio" = image.bootInitramfs;
    "lifecycle-rootfs.erofs" = lifecycle-rootfs;
    "rootfs.erofs" = rootfs;
    "wrong-root.erofs" = wrongRoot;
    "network-test" = "${network-test}/bin/network-test";
    "user-trap" = "${user-trap}/bin/user-trap";
    "getdents-inode" = "${getdents-inode}/bin/getdents-inode";
    "file-timestamps" = "${file-timestamps}/bin/file-timestamps";
    "open-file-metadata" = "${open-file-metadata}/bin/open-file-metadata";
    "file-creation-modes" = "${file-creation-modes}/bin/file-creation-modes";
    "readonly-access" = "${readonly-access}/bin/readonly-access";
    "external-file-metadata" = "${external-file-metadata}/bin/external-file-metadata";
    "file-byte-names" = "${file-byte-names}/bin/file-byte-names";
    "file-append-flags" = "${file-append-flags}/bin/file-append-flags";
  };

  package = pkgs.stdenvNoCC.mkDerivation {
    pname = "linux-guest";
    inherit ((builtins.fromJSON (builtins.readFile ../../../packages/linux-guest/package.json)))
      version
      ;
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
      cp -rT ${kernel}/dist packages/kernel/dist
      cp -rT ${bytes}/dist packages/bytes/dist
      cp ${agentDisk} packages/linux-guest/agent.img
      pnpm --filter=@wasys-dev/guest check
      pnpm --filter=@wasys-dev/guest build

      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall

      mkdir -p $out
      node scripts/pack-package.mjs packages/linux-guest --out $out/package.tgz
      tar -xzf $out/package.tgz --strip-components=1 -C $out

      runHook postInstall
    '';
  };

  integration-test =
    name: command:
    pkgs.stdenvNoCC.mkDerivation {
      pname = name;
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
        cp ${agentDisk} packages/linux-guest/agent.img
        pnpm --filter=@wasys-dev/guest-tests check

        LINUX_GUEST_TEST_ASSETS=${test-assets} \
          timeout --kill-after=5 300 ${command}

        runHook postBuild
      '';

      installPhase = ''
        mkdir $out
      '';
    };

  integration = integration-test "linux-guest-integration-test" "pnpm --filter=@wasys-dev/guest-tests test";
  node-filesystem = integration-test "linux-guest-node-filesystem-test" (
    "pnpm --filter=@wasys-dev/guest-tests exec node --test --test-concurrency=1 "
    + "virtio-fs-node-guest.test.ts"
  );
  networking = integration-test "linux-guest-networking-test" "pnpm --filter=@wasys-dev/guest-tests exec node --test --test-concurrency=1 networking.test.ts";
in
package
// {
  checks.tests = {
    assets = test-assets;
    inherit integration node-filesystem networking;
  };
}
