;; Test-only contract. Alice can only reach the escrow through Transfer, so this
;; forwards raw argument bytes straight to it: callstack [Forwarder, Transfer].
;; Rebuild: wasm-as forwarder.wat -o forwarder.wasm, then update SHA256SUMS.
;;
;; forward: contract[32] | name_len u32 LE | name[32], zero padded | callee args
;; query:   contract[32], ignored | name_len u32 LE | name[32]     | query args
(module
  (import "env" "c" (func $c (param i32 i32 i32 i32 i64) (result i32)))
  (import "env" "hq" (func $hq (param i32 i32 i32) (result i32)))
  (import "env" "panic" (func $panic (param i32)))
  (memory (export "memory") 3)
  (global (export "A") i32 (i32.const 65536))

  ;; Forward byte copy. Safe here because dst never overlaps src from above.
  (func $copy (param $dst i32) (param $src i32) (param $n i32)
    (local $i i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (i32.store8 (i32.add (local.get $dst) (local.get $i))
          (i32.load8_u (i32.add (local.get $src) (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next))))

  (func $split (param $len i32) (result i32)
    (call $copy (i32.const 0) (i32.const 65536) (i32.const 68))
    (local.set $len (i32.sub (local.get $len) (i32.const 68)))
    (call $copy (i32.const 65536) (i32.const 65604) (local.get $len))
    (local.get $len))

  (func (export "forward") (param $len i32) (result i32)
    (local $r i32)
    (local.set $len (call $split (local.get $len)))
    (local.set $r (call $c (i32.const 0) (i32.const 36) (i32.load (i32.const 32))
      (local.get $len) (i64.const 0)))
    (if (i32.eq (local.get $r) (i32.const -1))
      (then ;; re-raise the callee's message: len u32 | utf8
        (local.set $len (i32.load (i32.const 65536)))
        (call $copy (i32.const 65536) (i32.const 65540) (local.get $len))
        (call $panic (local.get $len))
        (unreachable)))
    (if (i32.lt_s (local.get $r) (i32.const 0)) (then (unreachable)))
    (local.get $r))

  (func (export "query") (param $len i32) (result i32)
    (local.set $len (call $split (local.get $len)))
    (call $hq (i32.const 36) (i32.load (i32.const 32)) (local.get $len))))
