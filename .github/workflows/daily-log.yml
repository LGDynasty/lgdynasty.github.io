name: Daily change log
on:
  schedule:
    - cron: "30 17 * * *"   # 10:30 Pacific while daylight saving time is in effect
    - cron: "30 18 * * *"   # 10:30 Pacific the rest of the year (the one that misses the window just exits)
  workflow_dispatch:
    inputs:
      force:
        description: "Run now and skip the 10:30 Pacific check (for testing)"
        type: boolean
        default: false
concurrency:
  group: league-data
  cancel-in-progress: false
permissions:
  contents: write
jobs:
  log:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Is it 10:30 Pacific?
        id: gate
        run: |
          T=$(( $(TZ=America/Los_Angeles date +%-H) * 60 + $(TZ=America/Los_Angeles date +%-M) ))
          if [ "${{ inputs.force }}" = "true" ] || { [ $T -ge 600 ] && [ $T -le 705 ]; }; then echo "go=true" >> "$GITHUB_OUTPUT"; else echo "go=false" >> "$GITHUB_OUTPUT"; fi
      - uses: actions/setup-node@v4
        if: steps.gate.outputs.go == 'true'
        with:
          node-version: 20
      - name: Fresh data pull
        if: steps.gate.outputs.go == 'true'
        run: |
          node fetch-fantrax.mjs
          node fetch-sleeper.mjs || true
          node fetch-basketball.mjs || true
      - name: Write the change log
        if: steps.gate.outputs.go == 'true'
        run: node daily-log.mjs
        env:
          FORCE: ${{ inputs.force }}
      - name: Commit changes
        if: steps.gate.outputs.go == 'true'
        run: |
          git config user.name "dynasty-hub-bot"
          git config user.email "bot@users.noreply.github.com"
          git add data
          git diff --staged --quiet || (git commit -m "Daily change log" && git pull --rebase && git push)
