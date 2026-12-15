{
  bytes,
  kernel,
  pkgs,
}:

pkgs.stdenvNoCC.mkDerivation {
  pname = "opfs-disk-worker";
  version = "0.0.0";
  dontUnpack = true;
  nativeBuildInputs = [ pkgs.esbuild ];

  installPhase = ''
    mkdir -p node_modules/@wasys-dev $out
    ln -s ${bytes} node_modules/@wasys-dev/bytes
    esbuild ${../../apps/site}/opfs-disk-worker.js \
      --bundle \
      --format=esm \
      --minify \
      --alias:@wasys-dev/kernel/virtio/block.js=${kernel}/dist/virtio/block.js \
      --alias:@wasys-dev/kernel/virtio/remote.js=${kernel}/dist/virtio/remote.js \
      --outfile=$out/opfs-disk-worker.js
  '';
}
