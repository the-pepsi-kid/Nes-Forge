# AL-EXP-02 receipt-free panel issue

A direct `experiment.discoverMetatiles` command can finish successfully while the visible
Experimental Discovery panel keeps its previous “Running” text. The command stores the result and
returns it to the caller. The panel's **Run demonstration** button renders its result on completion,
and `experiment.attachVerification` renders the stored result when a verification receipt is attached.

Reproduce in a clean Chromium context with the bundled synthetic demonstration fixture. Call
`experiment.discoverMetatiles` with the fixture's bytes, training steps and holdout steps. The
command returns a candidate and the execution status clears. The visible panel still shows
“Running” and may lack lifecycle details. Selecting **Run demonstration** displays the finished
candidate and its same-engine lifecycle without an independent receipt.

The public AL-EXP-02 suite without FCEUX reproduced this assertion on the public baseline and the
Slice 0C baseline. The FCEUX-enabled acceptance path attaches a receipt before that assertion.
Track rendering after direct invocation as its own UI issue. AL-REC-02 corrects the existing
`approve` argument schema and leaves the panel renderer and receipt boundaries in place.
