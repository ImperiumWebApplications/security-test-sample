# Security test of a web app: a sample, with a second test after the fixes

This is what you get when I test the security of your app: a report your developer can work with, a second test after the fixes, and a letter you can show your own customers. To show it, I tested a demo of mine, a class-booking app (React, Node.js, Postgres).

[![The list of findings from the sample report](report/1-cover.png)](report/security-test-sample.pdf)

**[Read the sample report and the letter (PDF, 12 pages)](report/security-test-sample.pdf)**

This is a demo, not client work, and I tested my own app, so it wasn't an independent test. Everybody in it is made up. I used AI coding tools to build the app, to test it and to write the report.

## What the test found

| # | Finding | Severity | First test | Second test |
|---|---|---|---|---|
| 1 | The secret key to the payment account is in the web page | Critical | Found | Gone |
| 2 | Anyone can mark a booking as paid | High | A made-up message was enough | Refused |
| 3 | Any customer can open the owner's customer list | High | 121 accounts | Refused |
| 4 | Any customer can open everybody's bookings | High | 182 of 182 | 0 of 182 |
| 5 | Passwords can be guessed without limit | Medium | 200 of 200 checked | 5 of 200, partly fixed |
| 6 | One customer can take every free place without paying | Medium | 218 of 218 | 3 of 218 |
| 7 | The sign-in tells strangers who has an account | Medium | 22 ms or 0.5 ms | The same answer and time |
| 8 | Error messages show how the app is built | Medium | 9 of 10 | 0 of 10 |
| 9 | Sessions never end, not even by signing out | Medium | Still signed in | Refused |
| 10 | The last place can be sold more than once | Medium | 8 times | Once |
| 11 | Scripts on the page can read the session token | Low | Yes | No |
| 12 | Session tokens are stored in readable form | Low | Yes | No |
| 13 | The browser is not told to protect visitors | Low | 6 protections missing | All there |
| 14 | Attacks leave no trace | Low | 11 attacks, 0 lines | 11 attacks, 11 lines |

Eight of these go back to faults I planted on purpose for an [earlier sample](https://github.com/ImperiumWebApplications/app-health-check-sample). The other six I hadn't planted, and several of them were still in the version I had already fixed there.

## Run it
You need Node.js 22 or newer on macOS or Linux (on Windows, use WSL). Nothing leaves your computer, apart from the package check, which asks npm.

    npm install
    npm test                    # 28 tests on both versions, 4 more on the fixed one, and 10 everyday tasks
    npm run control             # builds 16 faults into copies of the fixed app and checks that the tests find them

The tests in a real browser need Python and Playwright (`pip install playwright`, `playwright install chromium`):

    npm run browser

To click through it yourself: `npm run start:first` or `npm run start:second`. Don't put the first version online.

## Files
- first/: the app as built, with the faults. second/: the same app with the fixes, and changes.sql for the database
- shared/ and web/: the made-up data and the page, the same for both
- tests/: list.mjs holds every test, browser.py the ones that need a browser, control.mjs the check of the tests
- evidence/: what each test sent and got back. Long series show the first six and the last four requests
- report/: the report with the letter, and two pictures of it

## What this doesn't show
The app ran only on my computer, so HTTPS, hosting and heavy traffic weren't tested. The database is PGlite, a small Postgres that runs inside the app and handles one booking at a time. Finding 10 needs the 5 ms that the test adds to each database call, about the trip to a hosted database. The demo has no sign-up, and its accounts share one password and one salt: don't copy that part.
