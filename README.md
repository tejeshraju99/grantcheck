# GrantCheck

Find permission problems in your Salesforce DX project before you deploy, and see exactly whose access changes.

GrantCheck reads the profiles and permission sets on your computer. It never signs in to an org, never deploys, makes no network requests and collects no usage data.

## Check permissions as you work

Open a profile or permission set and problems appear in the editor and the Problems panel. To check every file at once, run **GrantCheck: Check All Profiles and Permission Sets**.

| Check | What it finds |
| --- | --- |
| `required-field` | Field permissions on required and master-detail fields, which Salesforce rejects |
| `edit-without-read` | Fields that are editable but not readable |
| `object-dependency` | Object permissions that need another one, such as Delete without Edit |
| `duplicate-entry` | The same field or object listed twice |
| `read-only-field` | Edit access on formula, roll-up summary and auto-number fields |
| `unknown-field` | Custom fields that are not in your project |
| `field-without-object` | Field access in a file that doesn't give Read on the object |

Use the quick fix on a problem to resolve it. **GrantCheck: Fix Safe Problems in This File** makes only the fixes that change nobody's access. Fixes leave the rest of the file, including comments, as it was.

## See who has access

Open a field or object file. The line above it shows how many profiles and permission sets give access. Select it for the full list, then choose one to jump to the entry. You can also run **GrantCheck: Who Has Access to…** and type an API name.

## Review access changes

Run **GrantCheck: Review Access Changes Against a Branch** and enter a branch, such as `origin/main`. You get a list of the access each profile and permission set gained or lost, with high-risk grants such as Modify All Data first. Copy it as Markdown for your pull request.

## Requirements

- Visual Studio Code 1.90 or later
- A Salesforce DX project in source format, with `sfdx-project.json`
- Git, only for the access review

## Settings

- `grantcheck.disabledChecks`: checks to turn off
- `grantcheck.baseBranch`: the branch suggested for an access review
- `grantcheck.showAccessSummary`: show or hide the line above field and object files

## Known limits

- GrantCheck knows only what is in your project. It can't see fields, access or user assignments that exist only in an org.
- Permission set groups, muting permission sets and decomposed permission sets are not included.
- "Who has access" covers field and object permissions. It doesn't count system permissions such as View All Data, or sharing rules.
- It doesn't check whether Apex classes, tabs, apps or record types exist.
- The access review compares saved files. It leaves out field entries that have no effect, such as those on required fields.

## Report a problem

[Open an issue on GitHub](https://github.com/tejeshraju99/grantcheck/issues). Remove org names, user names and anything else private from the examples you share.

GrantCheck is an independent project. It is not made or endorsed by Salesforce. Salesforce is a trademark of Salesforce, Inc.
