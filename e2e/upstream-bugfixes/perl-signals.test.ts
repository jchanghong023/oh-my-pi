import { type Context, test } from "../helpers/suite";

export default [
	test("Windows 内置 Perl 向自身发送 TERM 只终止当前脚本", async (t: Context) => {
		t.step("默认 TERM 跳过剩余语句、析构和 END，外层 Bash 继续运行并读取退出码");
		const result = await t.cli([
			"bash",
			"-c",
			`export OMP_PERL_FALLBACK=0
perl -e 'END { print STDERR "END" } sub DESTROY { print STDERR "DESTROY" } my $o = bless {}; kill "TERM", $$; print STDERR "survived";'
printf 'status=%s\n' "$?"
perl -e '$SIG{TERM} = "IGNORE"; print kill(0, $$), ":", kill(15, $$), ":"; $SIG{TERM} = sub { print shift }; kill "SIGTERM", $$;'`,
		]);
		t.equal(result.code, 0);
		t.equal(result.stderr, "");
		t.equal(result.stdout.replaceAll("\r\n", "\n"), "status=143\n1:1:TERM");
	}),
];
