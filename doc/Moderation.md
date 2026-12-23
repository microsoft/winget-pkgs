# Moderation Overview

The Windows Package Manager community repository is the location for manifests published in the default Windows Package Manager source. Automated pipelines validate and publish these manifests. The quality of the metadata has a direct impact on customer experience. Human review has proven to be an invaluable tool for ensuring we can provide the best experiences.

## Moderators

In addition to Microsoft employees, several community members have been identified through their high-quality submissions, willingness to help others, and adherence to our [code of conduct](../CODE_OF_CONDUCT.md).

When we initially implemented moderation, we observed several objective criteria. These included the number of Pull Requests (PR)s made, the length of time they had been active in the project, and their interaction with others who submitted PRs.

Our intent was not to introduce a numbers game for others to achieve and automatically become a moderator. Our goal from now on is to ensure the community is sufficiently supported by individuals who have the technical knowledge and a proven track record of success. Becoming a moderator is like becoming a [Microsoft Most Valuable Professional](https://mvp.microsoft.com/en-us/Pages/what-it-takes-to-be-an-mvp). There isn't a set formula. We're looking at what individual contributors are doing, and how they are doing it. If the need arises to add additional moderators, nominations may come from one of the core team members or an existing moderator. We will publicly disclose the nomination in a discussion. If the nominee agrees to the requirements in this document, they may be awarded the status of moderator.

| Windows Package Manager Administrators |
| ------------------------------------- |
| **[@AmelBawa-msft](https://github.com/AmelBawa-msft)** |
| **[@denelon](https://github.com/denelon)** |
| **[@dkbennett](https://github.com/dkbennett)** |
| **[@florelis](https://github.com/florelis)** |
| **[@hackean-msft](https://github.com/hackean-msft)** |
| **[@JohnMcPMS](https://github.com/JohnMcPMS)** |
| **[@Madhusudhan-MSFT](https://github.com/Madhusudhan-MSFT)** |
| **[@msftrubengu](https://github.com/msftrubengu)** |
| **[@ranm-msft](https://github.com/ranm-msft)** |
| **[@stephengillie](https://github.com/stephengillie)** |
| **[@yao-msft](https://github.com/yao-msft)** |

| Community Moderators |
| -------------------- |
| **[@ImJoakim](https://github.com/ImJoakim)** |
| **[@ItzLevvie](https://github.com/ItzLevvie)** |
| **[@jedieaston](https://github.com/jedieaston)** |
| **[@mdanish-kh](https://github.com/mdanish-kh)** |
| **[@russellbanks](https://github.com/russellbanks)** |
| **[@taras-janea](https://github.com/taras-janea)** |
| **[@Trenly](https://github.com/Trenly)** |

## Emeritus Moderators

We are grateful to the following community members for their service as moderators. Their contributions helped shape the Windows Package Manager community repository, and we thank them for their dedication and the time they gave to support contributors. Emeritus moderators are always welcome to return as active moderators on request.

| Emeritus Moderators |
| ------------------- |
| **[@KaranKad](https://github.com/KaranKad)** |
| **[@OfficialEsco](https://github.com/OfficialEsco)** |
| **[@quhxl](https://github.com/quhxl)** |

# Information for Contributors

Sometimes contributors may request assistance from moderators in order to take action on issues or pull requests. This section is designed to help contributors know how best to contact moderators.

## Before You Request Assistance

Before requesting assistance, please work through these recommendations first:

1. **Please be patient.** Moderators may be busy or working on pressing matters. They generally prioritize the oldest open pull requests that have completed validation and are otherwise ready for moderator review. A pull request's exact position may vary because different submissions require different levels of scrutiny:

   - [**New versions ready for moderator review, oldest first**](https://github.com/microsoft/winget-pkgs/pulls?q=is%3Apr+is%3Aopen+label%3ANew-Manifest+label%3AValidation-Completed+-label%3ANew-Package+-label%3ANeeds-Author-Feedback+-label%3ANeeds-Attention+-label%3ABlocking-Issue+-label%3ANeeds-CLA+-label%3AChanges-Requested+-label%3AModerator-Approved+-label%3AValidation-Domain+-label%3AValidation-Executable-Error+sort%3Acreated-asc): Updates to established packages may require less scrutiny when prior manifests provide clear precedent for the package identity, installer source, and metadata.
   - [**New packages ready for moderator review, oldest first**](https://github.com/microsoft/winget-pkgs/pulls?q=is%3Apr+is%3Aopen+label%3ANew-Package+label%3AValidation-Completed+-label%3ANeeds-Author-Feedback+-label%3ANeeds-Attention+-label%3ABlocking-Issue+-label%3ANeeds-CLA+-label%3AChanges-Requested+-label%3AModerator-Approved+-label%3AValidation-Domain+-label%3AValidation-Executable-Error+sort%3Acreated-asc): New packages generally require more scrutiny because moderators must establish package identity, installer provenance, metadata accuracy, and policy compliance without prior manifest history.
   - [**Pull requests awaiting author feedback, oldest first**](https://github.com/microsoft/winget-pkgs/pulls?q=is%3Apr+is%3Aopen+label%3ANeeds-Author-Feedback+sort%3Acreated-asc): These pull requests are not currently waiting on moderator approval. Review the comments and validation labels, make the requested changes, and respond when the pull request is ready for another review.

   These lists can help you understand the approximate position and state of your pull request, but they are not strict queues. Validation results, security or policy concerns, package complexity, and contributor responses may change the order in which pull requests are reviewed.
2. If you've submitted a pull request and it hasn't been approved, review any comments and labels to ensure no action or information is outstanding from you.
3. If you're helping on an existing package (new version, change, etc), consider contacting any regular package maintainer and ask for their assistance. They may be able to help vouch for your issue/pull request or help explain why it's stuck.

In spite of the above, if the issue or pull request is urgent (i.e. critical security vulnerability, breaking change, etc.), it's better to ask first so that help can be added immediately while you work through the above questions.

## Where to Request Assistance

### GitHub Mentions

For infrequent contributors, GitHub @mentions are likely the easiest way to get attention. As there are many moderators in the project, the best way to know who to tag is to check [recently closed pull requests](https://github.com/microsoft/winget-pkgs/pulls?q=is%3Apr+is%3Aclosed+label%3AModerator-Approved) and see which moderator(s) have closed recent pull requests. This is a generally indicative of which moderator(s) are active and able to assist.

> [!NOTE]
> Community moderators can assist with standard manifest reviews, but pull requests with a red `Policy-*`, `Validation-Domain`, or `Validation-Executable-Error` label require review by a Windows Package Manager administrator. Mentioning a community moderator will not advance an administrator-only review. The current administrators are listed at the top of this document.

Please ensure when you mention a moderator to include a clear and concise note of what action you are requesting. Please only mention a maximum of two moderators at a time to prevent miscommunications.

### Matrix Room

> [!NOTE]
> Use of Matrix requires user discretion as it is a federated communication system. Any privacy policies, software EULAs, user content agreements, etc the user agrees to are unrelated to the winget-pkgs repository and the winget project. Users joining the Microsoft_winget-pkgs room are required to abide by the [code of conduct](../CODE_OF_CONDUCT.md)

For frequent contributors, there is a Matrix room where many moderators regularly participate. For quick requests (e.g. "Could someone please check out PR#####?") which are addressed to the entire room rather than specific moderators, this is a better option than GitHub Mentions.

Any significant technical discussions should be posted on GitHub comments so that conversations and troubleshooting can be available to the community, search engines, etc.

[Gitter.im (Homeserver) Link](https://gitter.im/Microsoft/winget-pkgs)

Matrix Room Alias (for all other homeservers): `#Microsoft_winget-pkgs:gitter.im`

# Information For Moderators

## Expectations

Moderators are expected to continue behaving in a manner consistent with what led to their nomination. In addition, they are given the ability to approve PRs for manifests. This should not be seen as the goal, however. The goal is to help ensure high-quality manifests and to help the community with package submission. They may request to discontinue this responsibility at any time and for any reason, and it will be honored.

### Maintaining Moderator Status

Moderator status reflects ongoing, active participation in the project. A moderator is considered active if they have reviewed at least ten (10) pull requests covering at least ten (10) different packages within the trailing twelve (12) months.

The core team periodically reviews moderators who fall below this activity bar. Removal is not automatic; each case is considered individually so that context — such as a temporary break or contributions in other areas of the project — can be taken into account. When a moderator is removed for inactivity, it is not a reflection on the quality of their past contributions, which remain appreciated.

Activity in other Windows Package Manager repositories may also be taken into consideration during this review, including:

* [winget-cli](https://github.com/microsoft/winget-cli) — the WinGet client (CLI, PowerShell modules, and COM API)
* [winget-cli-restsource](https://github.com/microsoft/winget-cli-restsource) — reference implementation for a REST-based winget package source
* [winget-command-not-found](https://github.com/microsoft/winget-command-not-found) — PowerShell 7 module that recommends packages for unrecognized commands
* [winget-create](https://github.com/microsoft/winget-create) — the Windows Package Manager Manifest Creator (`wingetcreate`)
* [winget-dsc](https://github.com/microsoft/winget-dsc) — WinGet DSC resources and sample configurations
* [winget-studio](https://github.com/microsoft/winget-studio) — WinGet Studio

A moderator who has been removed for inactivity and later wishes to resume may be reinstated on request, at the discretion of the core team, without going through the nomination process again.

### Reviewing Pull Requests

Moderators should review PRs to ensure the metadata is accurate and that the Windows Package Manager will behave predictably with the given manifest. This includes checking the metadata and testing the installation of packages. Ideally, common issues will be documented and referred to for the sake of consistency. This might also include tips and tooling to help with the process. Some users are new to GitHub and may need a bit more support. We've all been new to Git at one point.

### Providing Feedback

Moderators are often on the front line when new issues are identified. They should collaborate with each other, the community, and the product team. This will help ensure the Windows Package Manager continues to improve. Sometimes this could be by creating an Issue or a Discussion. Other times this may just be discussion in a PR. Moderators are ambassadors for the Windows Package Manager. Their tone sets the example others will follow.

## Moderator Tools and Powers

Moderators are given several extra permissions in this repository. This details out some of the actions they can perform.

### Approving Pull Requests

> Trigger: Approve a pull request

Moderators are able to approve most pull requests for automatic merge. When a moderator approves a pull request, the `Moderator-Approved` label will automatically be added. If the automatic validation finds no issues with the pull request, it will be automatically merged.

### Re-Running Pull Request Validation

> Trigger: Comment `@wingetbot run` on a pull request

Occasionally the automatic validation runs into an issue which is transient, or may be solved by re-running the validation. This will remove most error labels and will cause the validation service to start a brand new validation instance.

### Removing Pull Request Feedback

> Trigger: Comment `[Policy] reset feedback` on a pull request

The bots which help keep the repository clean sometimes make mistakes or sometimes a moderator misclicks and accidentally requests changes. This can add the `Needs-Author-Feedback` or `Needs-Attention` labels to pull requests that don't need them. Moderators can remove these labels without re-running the pipelines to allow for the PR to be re-reviewed and merged.

### Marking CLA as Signed

> Trigger: Comment `[Policy] CLA Signed` on a pull request

When the Contributor License Agreement has been signed but the `Needs-CLA` label remains on a pull request, moderators can use this trigger to remove the label.

### Removing Labels

> Trigger: Comment `[Policy] Reset Labels` on a pull request or issue

Sometimes a label is misapplied or needs to be removed to keep things clean. This trigger will remove all labels that moderators have access to as well as some non-blocking pipeline labels such as `Possible-Duplicate`. After using this trigger, the applicable labels should be re-added using the triggers below.

### Closing or Re-opening Pull Requests and Issues

> Trigger: Comment `Close with reason: <reason>;` on a pull request or issue

> Trigger: Comment `Reopen with reason: <reason>;` on a pull request or issue

In order to help keep the issues queues clean, moderators are able to close/re-open pull requests and issues. It is important to exercise discretion when closing/re-opening, ensuring that it is done with good reason.
> [!IMPORTANT]
> The ending semicolon is required.

### Marking Issues as Duplicate

> Trigger: Comment `Duplicate of #<number>`

When duplicate issues are raised, moderators are able to use this special variation of the close command to mark them as duplicate. This adds the `Resolution-Duplicate` label and provides additional information to the issue's author, as opposed to simply closing the issue.
> Note: This does not work for cross-repository duplicates

### Tagging of Issues and Pull Requests

> Trigger: Comment `[Policy] <label-name>`

Moderators are often the first to see and triage new issues, and so they have the ability to apply certain labels to pull requests and issues. Below is a list of labels that moderators can apply:

* `Area-Bots`
* `Area-Client`
* `Area-External`
* `Area-Matching`
* `Area-Publish-Pipeline`
* `Area-Rebuild-Pipeline`
* `Area-Scope`
* `Area-Validation-Pipeline`
* `Blocking-Issue`
* `Dependencies`
* `DriverInstall`
* `DSC`
* `Error-Hash-Mismatch`
* `Error-Installer-Availability`
* `Hardware`
* `Help-Wanted`
* `Highest-Version-Removal`
* `Icon`
* `In-PR`
* `Installer-Error`
* `Installer-Issue`
* `Interactive-Only-Download`
* `Interactive-Only-Installer`
* `Issue-Bug`
* `Issue-Docs`
* `Issue-Feature`
* `Last-Version-Removal`
* `License-Blocks-Install`
* `Manifest-Singleton-Deprecated`
* `Manifest-Validation-Error`
* `Moderator-Approved`
* `Needs-Attention`
* `Needs-Author-Feedback`
* `Needs-CLA`
* `Needs-Manual-Merge`
* `Needs-Manual-Review`
* `Needs-Review`
* `Network-Blocker`
* `No-Recent-Activity`
* `Package-Request`
* `Package-Update`
* `Portable-Archive`
* `Portable-JAR`
* `PSA`
* `Scripted-Application`
* `Testing`
* `Upgrade-Issue`
* `Validation-Skip-Automations`
* `Version-Parameter-Mismatch`
* `Windows-Features`
* `Zip-Binary`

> [!NOTE]
>
> * Applying the following labels will automatically add `Blocking-Issue`
>   * `Hardware`
>   * `Interactive-Only-Installer`
>   * `License-Blocks-Install`
>   * `Portable-Archive`
>   * `Windows-Features`
>   * `Zip-Binary`
> * Adding `Needs-Attention` to a PR will automatically assign the repository maintainers
> * `[Policy] Unblocked` will remove `Blocking-Issue` label.
