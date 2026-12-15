{
  pkgs,
  lib,
  debug,
  wasmBits ? 32,
  linux64Abi ? false,
  deduplicateMmapSearch ? true,
  enableForkContinuation ? false,
  enableDynamicLoader ? false,
  enableBrkSyscall ? false,
  enableCooperativePoll ? false,
  llvm-toolchain-unwrapped,
  src ? pkgs.fetchFromGitHub {
    owner = "wasys-dev";
    repo = "musl";
    rev = "6f329948933286e81304af36e1a563f6980152be";
    hash = "sha256-oxnU88X9/32Pl25f1WIsrmfjOeDbJrU0cw2+C9w3xLQ=";
  },
}:

let
  platform = import ../platform.nix { inherit lib wasmBits; };
in
assert builtins.elem wasmBits [
  32
  64
];
assert !linux64Abi || wasmBits == 64;
assert !(enableForkContinuation && enableDynamicLoader);
assert !(enableCooperativePoll && enableDynamicLoader);

pkgs.stdenvNoCC.mkDerivation (
  {
    name = "musl-wasm${toString wasmBits}${lib.optionalString linux64Abi "-linux64-abi"}${lib.optionalString enableCooperativePoll "-poll"}";
    inherit src;

    nativeBuildInputs = [ llvm-toolchain-unwrapped ];

    # TODO: split for size, only relevant for dynamic linking
    # outputs = [ "out" "dev" ];
    configurePhase = ''
      runHook preConfigure

      cat >config.mak <<EOF
      ARCH=wasm32
      WASM_BITS=${toString wasmBits}
      prefix=$out
      syslibdir=$out
      # LLVM 22 requires an explicit policy for the executable-owned heap
      # globals and SjLj tag used by the retained PIC libc.so output. This
      # affects its link only; ordinary executables keep strict resolution.
      LDFLAGS_AUTO=-Wl,--unresolved-symbols=import-dynamic,--shared-memory,--import-memory,--max-memory=${toString platform.maximumMemoryBytes}
      # The wasm Clang target defaults globals to hidden visibility. Dynamic
      # libc exports need public definitions visible while src/include's
      # explicit hidden allocator declarations remain internal.
      CFLAGS=${lib.optionalString debug "-g"}${
        lib.optionalString (!deduplicateMmapSearch) " -DWASM_MMAP_DEDUP_SEARCH=0"
      }${lib.optionalString enableForkContinuation " -DWASM_FORK_CONTINUATION=1"}${lib.optionalString enableDynamicLoader " -fvisibility=default -DWASM_DYNAMIC_LOADER=1"}${lib.optionalString enableBrkSyscall " -DWASM_BRK_SYSCALL=1"}${lib.optionalString enableCooperativePoll " -fsanitize-coverage=trace-pc,no-prune,edge"}${lib.optionalString linux64Abi " -mabi=linux64"}
      ${lib.optionalString linux64Abi "CFLAGS_ALL += --target=${platform.targetTriple}"}
      EOF

      ${lib.optionalString enableCooperativePoll ''
        # Keep the clone/native-TLS transition free of compiler callbacks. Its
        # inherited parent TLS may cease to be live before the child owns TLS.
        # Both pthread and C11 startup initialize native TLS before other calls.
        cat >>config.mak <<'EOF'
        obj/src/thread/wasm32/clone.o obj/src/thread/wasm32/clone.lo obj/src/thread/pthread_create.o obj/src/thread/pthread_create.lo: CFLAGS_ALL += -fno-sanitize-coverage=trace-pc,no-prune,edge
        EOF
      ''}

      runHook postConfigure
    '';

    buildPhase = ''
      runHook preBuild
      make clean
      make -j$NIX_BUILD_CORES
      runHook postBuild
    '';

    postPatch = ''
      if ! grep -q 'posix_spawn_file_actions_addclose_except_np' include/spawn.h; then
        awk '
          /posix_spawn_file_actions_addfchdir_np/ {
            print
            print "int posix_spawn_file_actions_addclose_except_np(posix_spawn_file_actions_t *__restrict, int, const int *, size_t);"
            found = 1
            next
          }
          { print }
          END { if (!found) exit 1 }
        ' include/spawn.h > include/spawn.h.tmp && mv include/spawn.h.tmp include/spawn.h
      fi
    '';

    installPhase = ''
      runHook preInstall
      mkdir $out
      make -j$NIX_BUILD_CORES install-libs install-headers
      runHook postInstall
    '';
  }
  // {
    patches = [
      ./wasm-crt1.patch
      ./wasm-remove-start-c-decl.patch
      ./wasm-mincore.patch
      ./wasm-mmap-query.patch
      ./wasm-cancel-completed-syscall.patch
      ./wasm-posix-spawn-close-except.patch
    ]
    ++ lib.optional enableForkContinuation ./fork-continuation.patch
    ++ lib.optional enableDynamicLoader ./dynamic-loader.patch
    ++ lib.optional enableCooperativePoll ./cooperative-poll.patch;
  }
)
