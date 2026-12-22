# Template formula; publish.yml stamps the release tarball and bottle SHA256 into the GitHub Release asset.
class Omega < Formula
  desc "Terminal-first agent framework, Society runtime, and local Studio by Future AGI"
  homepage "https://docs.futureagi.com/docs/omega/"
  url "https://github.com/future-agi/omega/releases/download/v1.0.0/omega-cli-1.0.0.tar.gz"
  sha256 "REPLACE_WITH_RELEASE_TARBALL_SHA256"
  license "Apache-2.0"

  bottle do
    root_url "https://github.com/future-agi/omega/releases/download/v1.0.0"
    sha256 cellar: :any_skip_relocation, all: "REPLACE_WITH_BOTTLE_SHA256"
  end

  depends_on "node"

  def install
    libexec.install Dir["*"]
    node_bin = Formula["node"].opt_bin/"node"
    entry = [
      libexec/"package/omega-launch.cjs",
      libexec/"omega-launch.cjs",
      libexec/"package/omega.mjs",
      libexec/"omega.mjs",
    ].find(&:exist?)
    odie "Omega CLI launcher not found in #{libexec}" unless entry

    (bin/"omega").write <<~SH
      #!/bin/bash
      exec "#{node_bin}" -- "#{entry}" "$@"
    SH
    chmod 0755, bin/"omega"
  end

  def caveats
    <<~EOS
      Get started with Omega:
        omega setup      # connect a model provider (OpenAI, Anthropic, Gemini, or Gateway)
        omega chat       # launch the interactive terminal chat experience
        omega dev        # open local Omega Studio
    EOS
  end

  test do
    assert_match(/\d+\.\d+\.\d+/, shell_output("#{bin}/omega --version"))
  end
end
