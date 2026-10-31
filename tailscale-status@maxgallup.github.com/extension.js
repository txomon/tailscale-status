import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension, gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";


const statusString = "Status: ";
const enabledString = "🟢";
const disabledString = "⚫";
const ownConnectionString = "💻";

class TailscaleNode {
    /**
     * @param {boolean} _isMullvadExitNode
     * @param {string[]} _groupPath - e.g. ["Mullvad", "Norway", "Oslo"]
     */
    constructor(_name, _address, _online, _offersExit, _usesExit, _isSelf, _isMullvadExitNode, _groupPath) {
        this.name = _name;
        this.address = _address;
        this.online = _online;
        this.offersExit = _offersExit;
        this.usesExit = _usesExit;
        this.isSelf = _isSelf;
        /** We probably want to ignore these for anything that's not picking an exit node. */
        this.isMullvadExitNode = _isMullvadExitNode;
        /** Currently just used to group the Mullvad exit nodes, but code is structured to take arbitrary groupings. */
        this.groupPath = _groupPath;
    }

    get line() {
        var statusIcon;
        if (this.isSelf) {
            statusIcon = ownConnectionString;
        } else if (this.online) {
            statusIcon = enabledString;
        } else {
            statusIcon = disabledString;
        }
        return statusIcon + " " + this.address + " " + this.name;
    }
}

/** @type {TailscaleNode[]} */
let nodes = [];
/** @typedef {{nodes: TailscaleNode[], subTrees: {[k: string]: NodesTree}}} NodesTree */
/** @type {NodesTree} */
let nodesTree = { nodes: [], subTrees: {} }
/** @typedef {{id: string, nickname: string, tailnet: string, account: string, selected: boolean}} Profile */
/** @type {Profile[]} */
let profiles = [];

let nodesMenu;
let accountsMenu;
let accountIndicator;
let exitNodeMenu;
let sendMenu;
let statusItem;
let authItem;

let health;

let receiveFilesItem
let shieldItem;
let acceptRoutesItem;
let allowLanItem;
let statusSwitchItem;
let downloads_path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
let icon;
let icon_down;
let icon_up;
let icon_exit_node;


function myWarn(string) {
    console.log("🟡 [tailscale-status]: " + string);
}

function myError(string) {
    console.log("🔴 [tailscale-status]: " + string);
}


function extractNodeInfo(json) {
    nodes = [];
    nodesTree = { nodes: [], subTrees: {} };

    var me = json.Self;
    if (me.TailscaleIPs != null) {
        nodes.push(new TailscaleNode(
            me.DNSName.split(".")[0],
            me.TailscaleIPs[0],
            me.Online,
            me.ExitNodeOption,
            me.ExitNode,
            true,
            false,
            []
        )
        );
    }
    for (let p in json.Peer) {
        var n = json.Peer[p];
        let isMullvad = false;
        let groupPath = [];
        // We special-case these guys. Tailscale clients sometimes refer to "Location-based exit nodes",
        // perhaps in future it should be done by nodes with a .Location instead?
        if (n.Tags?.includes('tag:mullvad-exit-node')) {
            isMullvad = true;
            if (n.Location?.Country && n.Location?.City) {
                groupPath = ["Mullvad", n.Location.Country, n.Location.City];
            } else {
                groupPath = ["Mullvad"]
            }
        }
        if (n.TailscaleIPs != null) {
            nodes.push(new TailscaleNode(
                n.DNSName.split(".")[0],
                n.TailscaleIPs[0],
                n.Online,
                n.ExitNodeOption,
                n.ExitNode,
                false,
                isMullvad,
                groupPath
            ));
        }

    }
    nodes.sort(combineSort(sortProp('isSelf'), sortProp('online', 'desc'), sortArrProp('groupPath'), sortProp('name')))

    for (const n of nodes) {
        let t = nodesTree;
        // recurse into / initialize the tree, one level per entry in groupPath
        for (const p of n.groupPath) {
            if (!(p in t.subTrees)) {
                t.subTrees[p] = { nodes: [], subTrees: {} }
            }
            t = t.subTrees[p]
        }
        t.nodes.push(n);
    }
}

function sortArrProp(p) {
    return function comp(a, b) {
        const [_aa, _bb] = [a[p] ?? [], b[p] ?? []]
        for (let i = 0; i < Math.max(_aa.length, _bb.length); i++) {
            const [_a, _b] = [_aa[i], _bb[i]]
            if (_a < _b) {
                return -1;
            } else if (_b < _a) {
                return 1;
            } else {
                continue;
            }
        }
    }
}
/** @param {'desc' | undefined} desc - descending sort */
function sortProp(p, desc=undefined) {
    return function comp(a, b) {
        if (desc == 'desc') {
            [b, a] = [a, b];
        }
        const [_a, _b] = [a[p], b[p]];
        if (_a < _b) {
            return -1;
        } else if (_b < _a) {
            return 1;
        } else {
            return 0;
        }
    }
}
function combineSort(...sorters) {
    return function comp(a, b) {
        for (const fn of sorters) {
            const res = fn(a, b);
            if (res != 0) {
                return res
            }
            // else this sorter considers them equal, try the next one.
        }
    }
}
function getUsername(json) {
    let id = 0
    if (json.Self.UserID != null) {
        id = json.Self.UserID
    }
    if (json.User != null) {
        for (const [key, value] of Object.entries(json.User)) {
            if (value.ID === id) {
                return value.LoginName
            }
        }
    }
    return json.Self.HostName
}
function setStatus(json) {
    authItem.label.text = "Logged in: " + getUsername(json);
    health = json.Health
    switch (json.BackendState) {
        case "Running":
            icon.gicon = icon_up;
            statusSwitchItem.setToggleState(true);
            statusItem.label.text = statusString + "up (no exit-node)";
            nodes.forEach((node) => {
                if (node.usesExit) {
                    statusItem.label.text = statusString + "up (exit-node: " + node.name + ")";
                    icon.gicon = icon_exit_node;
                }
            })
            setAllItems(true);
            break;
        case "Stopped":
            icon.gicon = icon_down;
            statusSwitchItem.setToggleState(false);
            statusItem.label.text = statusString + "down";
            nodes = [];
            setAllItems(false);
            statusSwitchItem.sensitive = true;
            break;
        case "NeedsLogin":
            icon.gicon = icon_down;
            statusSwitchItem.setToggleState(false);
            // Enrollment happens outside this extension, it only reports the state.
            statusItem.label.text = statusString + "needs login";
            authItem.label.text = "Not logged in";

            setAllItems(false);
            nodes = [];
            break;

        default:
            myError("Error: unknown state");
    }
}

function setAllItems(b) {
    shieldItem.sensitive = b;
    acceptRoutesItem.sensitive = b;
    allowLanItem.sensitive = b;
    statusSwitchItem.sensitive = b;
    receiveFilesItem.sensitive = b;
    nodesMenu.sensitive = b;
    sendMenu.sensitive = b;
    exitNodeMenu.sensitive = b;
    accountsMenu.sensitive = b;
}



function refreshNodesMenu() {
    nodesMenu.menu.removeAll();
    for (const node of nodes) {
        if (node.isMullvadExitNode) {
            continue;
        }

        let item = new PopupMenu.PopupMenuItem(node.line)
        item.connect('activate', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, node.address);
            Main.notify("Copied " + node.address + " to clipboard! (" + node.name + ")");
        });
        nodesMenu.menu.addMenuItem(item);
    };
}

/**
 * This is a PopupSubMenuMenuItem with some patches to make nested submenus work,
 * by default they don't work at all.
 */
const FixedSubMenuMenuItem = GObject.registerClass(
class FixedSubMenuMenuItem extends PopupMenu.PopupSubMenuMenuItem {
    _init(name, rootScroller) {
        super._init(name);
        this.rootScroller = rootScroller;

        // Monkey-patch scrolling - we'll leave scrolling to the rootScroller.
        // Disable scrolling on our own menu's ScrollBox.
        this.menu._needsScrollbar = () => false;
        this.menu.actor.set_mouse_scrolling(false);
    }

    _subMenuOpenStateChanged(menu, open) {
        super._subMenuOpenStateChanged(menu, open);

        // we've changed the height of a submenu. Gnome doesn't handle this properly,
        // so we need to go and tell the rootScroller that its height has changed.
        // Copy-paste from PopupSubMenu.open().
        {
            const needsScrollbar = this.rootScroller._needsScrollbar();

            this.rootScroller.actor.vscrollbar_policy = St.PolicyType.ALWAYS;

            if (needsScrollbar)
                this.rootScroller.actor.add_style_pseudo_class('scrolled');
            else
                this.rootScroller.actor.remove_style_pseudo_class('scrolled');
        }

    }
}
);

/**
 * @param {PopupMenu.PopupMenuBase} menu
 * @param {NodesTree} t
 * @param {string} indent
 * @param {PopupMenu.PopupMenuBase | null} rootScroller
 *   we need to keep track of the ExitNodes popupmenu so we can fix Gnome's buggy handling of nested
 *   submenus.
 */
function _refreshExitNodesMenu(menu, t, indent = '', rootScroller = null) {
    let usesExit = false;

    // Add any nodes to this level of the tree
    for (const node of t.nodes) {
        if (!node.offersExit) {
            continue;
        }

        const item = new PopupMenu.PopupMenuItem(indent+node.name)
        item.connect('activate', () => {
            cmdTailscale(["set", "--exit-node=" + node.address])
        });
        item.setOrnament(node.usesExit ? 1 : 0)
        menu.addMenuItem(item);
        usesExit ||= node.usesExit;
    }

    rootScroller = rootScroller || menu;

    // Add any subtress to this level of the tree
    for (const [name, st] of Object.entries(t.subTrees)) {
        const subMenu = new FixedSubMenuMenuItem(indent+name, rootScroller);

        const stUsesExit = _refreshExitNodesMenu(subMenu.menu, st, indent+' ', rootScroller)

        subMenu.setOrnament(stUsesExit ? 1 : 0)
        menu.addMenuItem(subMenu)
        usesExit ||= stUsesExit
    }

    return usesExit
}

function refreshExitNodesMenu() {
    exitNodeMenu.menu.removeAll();

    const usesExit = _refreshExitNodesMenu(exitNodeMenu.menu, nodesTree);

    var noneItem = new PopupMenu.PopupMenuItem('None');
    noneItem.connect('activate', () => {
        cmdTailscale(["set", "--exit-node="]);
    });
    noneItem.setOrnament(usesExit ? 0 : 1)
    exitNodeMenu.menu.addMenuItem(noneItem, 0);
}

function refreshSendMenu() {
    sendMenu.menu.removeAll();
    for (const node of nodes) {
        if (!node.online || node.isSelf || node.isMullvadExitNode) {
            continue;
        }

        var item = new PopupMenu.PopupMenuItem(node.name)
        item.connect('activate', () => {
            sendFiles(node.address);
        });
        sendMenu.menu.addMenuItem(item);
    }
}

function sendFiles(dest) {
    try {
        let proc = Gio.Subprocess.new(
            ["zenity", "--file-selection", "--multiple"],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        proc.communicate_utf8_async(null, null, (proc, res) => {
            try {
                let [, stdout, stderr] = proc.communicate_utf8_finish(res);
                if (proc.get_successful()) {
                    if (stdout != '') {
                        files = stdout.trim().split("|")
                        cmdTailscaleFile(files, dest)
                    }
                } else {
                    myError("zenity failed");
                }
            } catch (e) {
                myError(e);
            }
        });
    } catch (e) {
        myError(e);
    }
}


/**
 * Run `tailscale <args>` as the session user, who must be the tailscaled
 * operator. A failure is reported, never retried with more privileges.
 */
function runTailscale(args, onSuccess) {
    try {
        let proc = Gio.Subprocess.new(
            ["tailscale"].concat(args),
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        proc.communicate_utf8_async(null, null, (proc, res) => {
            try {
                let [, stdout, stderr] = proc.communicate_utf8_finish(res);
                if (proc.get_successful()) {
                    onSuccess(stdout);
                } else {
                    myError("'tailscale " + args.join(" ") + "' failed: " + stderr.trim());
                    Main.notify("tailscale " + args.join(" ") + " failed", stderr.trim());
                }
            } catch (e) {
                myError(e);
            }
        });
    } catch (e) {
        myError(e);
    }
}

function cmdTailscaleSwitchList() {
    runTailscale(["switch", "--list", "--json"], (stdout) => {
        profiles = JSON.parse(stdout);
        refreshAccountsMenu();
    });
}

function refreshAccountsMenu() {
    // Switching only makes sense with more than one profile on this machine.
    let multiple = profiles.length > 1;
    accountsMenu.visible = multiple;
    accountIndicator.visible = multiple;

    accountsMenu.menu.removeAll();
    for (const profile of profiles) {
        if (profile.selected) {
            accountIndicator.label.text = "Account: " + profile.account + " (" + profile.tailnet + ")";
        }
        let item = new PopupMenu.PopupMenuItem(profile.account + " (" + profile.tailnet + ")");
        item.setOrnament(profile.selected ? 1 : 0);
        item.connect('activate', () => {
            if (profile.selected) {
                return;
            }
            Main.notify("Switching to " + profile.account + " (" + profile.tailnet + ")");
            cmdTailscale(["switch", profile.id]);
        });
        accountsMenu.menu.addMenuItem(item);
    }
}

function cmdTailscaleStatus() {
    runTailscale(["status", "--json"], (stdout) => {
        const j = JSON.parse(stdout);
        extractNodeInfo(j);
        setStatus(j);
        refreshExitNodesMenu();
        refreshSendMenu();
        refreshNodesMenu();
    });
}

function cmdTailscale(args) {
    runTailscale(args, () => {
        cmdTailscaleStatus();
        cmdTailscaleSwitchList();
    });
}

function cmdTailscaleRecFiles() {
    runTailscale(["file", "get", downloads_path], () => {
        Main.notify('Saved files to ' + downloads_path);
    });
}

const TailscalePopup = GObject.registerClass(
    class TailscalePopup extends PanelMenu.Button {

        _init(dir_path) {
            super._init(0);

            icon_down = Gio.icon_new_for_string(dir_path + '/icon-down.svg');
            icon_up = Gio.icon_new_for_string(dir_path + '/icon-up.svg');
            icon_exit_node = Gio.icon_new_for_string(dir_path + '/icon-exit-node.svg');

            icon = new St.Icon({
                gicon: icon_down,
                style_class: 'system-status-icon',
            });

            this.add_child(icon);

            this.menu.connect('open-state-changed', (menu, open) => {
                if (open) {
                    cmdTailscaleStatus();
                    cmdTailscaleSwitchList();
                }
            });

            // monkey-patch to nuke this property - it's buggy, if submenus are in a tree,
            // then it causes the parent to close when a child is opened, even though the parent
            // should stay open so you can see the child!
            this.menu._setOpenedSubMenu = () => {};``

            // ------ MAIN STATUS ITEM ------
            statusItem = new PopupMenu.PopupMenuItem(statusString, { reactive: false });

            // ------ AUTH ITEM ------
            authItem = new PopupMenu.PopupMenuItem("Logged in", { reactive: false });


            // ------ ACCOUNT INDICATOR ------
            accountIndicator = new PopupMenu.PopupMenuItem("Account: ", { reactive: false});
            accountIndicator.visible = false;

            // ------ MAIN SWITCH ------
            statusSwitchItem = new PopupMenu.PopupSwitchMenuItem("Tailscale", false);
            statusSwitchItem.connect('activate', () => {
                if (statusSwitchItem.state) {
                    // A bare `up` only resumes an existing login, it changes no prefs.
                    cmdTailscale(["up"]);
                } else {
                    cmdTailscale(["down"]);
                }
            })

            // ------ ACCOUNTS ------
            accountsMenu = new PopupMenu.PopupSubMenuMenuItem("Accounts");
            accountsMenu.visible = false;

            // ------ NODES ------
            nodesMenu = new PopupMenu.PopupSubMenuMenuItem("Nodes");
            nodes.forEach((node) => {
                nodesMenu.menu.addMenuItem(new PopupMenu.PopupMenuItem(node.line));
            });

            // ------ SHIELD ------
            shieldItem = new PopupMenu.PopupSwitchMenuItem("Block Incoming", false);
            shieldItem.connect('activate', () => {
                if (shieldItem.state) {
                    cmdTailscale(["set", "--shields-up"]);
                } else {
                    cmdTailscale(["set", "--shields-up=false"]);
                }
            })


            // ------ ACCEPT ROUTES ------
            acceptRoutesItem = new PopupMenu.PopupSwitchMenuItem("Accept Routes", false);
            acceptRoutesItem.connect('activate', () => {
                if (acceptRoutesItem.state) {
                    cmdTailscale(["set", "--accept-routes"]);
                } else {
                    cmdTailscale(["set", "--accept-routes=false"]);
                }
            })

            // ------ ALLOW DIRECT LAN ACCESS ------
            allowLanItem = new PopupMenu.PopupSwitchMenuItem("Allow Direct Lan Access", false);
            allowLanItem.connect('activate', () => {
                if (allowLanItem.state) {
                    if (nodes[0].usesExit) {
                        cmdTailscale(["set", "--exit-node-allow-lan-access"]);
                    } else {
                        Main.notify("Must setup exit node first");
                        allowLanItem.setToggleState(false);
                    }
                } else {
                    cmdTailscale(["set", "--exit-node-allow-lan-access=false"]);
                }
            })

            // ------ RECEIVE FILES MENU ------
            receiveFilesItem = new PopupMenu.PopupMenuItem("Accept incoming files");
            receiveFilesItem.connect('activate', () => {
                cmdTailscaleRecFiles();
            })

            // ------ SEND FILES MENU ------
            sendMenu = new PopupMenu.PopupSubMenuMenuItem("Send Files");

            // ------ EXIT NODES -------
            exitNodeMenu = new PopupMenu.PopupSubMenuMenuItem("Exit Nodes");

            // ------ ABOUT MENU------
            let aboutMenu = new PopupMenu.PopupSubMenuMenuItem("About");
            let healthMenu = new PopupMenu.PopupMenuItem("Health")
            healthMenu.connect('activate', () => {
                if (health != null) {
                    Main.notify(health.join());

                } else {
                    Main.notify("null");
                }
            })
            let infoMenu = new PopupMenu.PopupMenuItem("This extension is in no way affiliated with Tailscale Inc.")
            let contributeMenu = new PopupMenu.PopupMenuItem("Contribute")
            contributeMenu.connect('activate', () => {
                Util.spawn(['xdg-open', "https://github.com/maxgallup/tailscale-status#contribute"])
            })


            // Order Matters!
            this.menu.addMenuItem(statusSwitchItem);
            this.menu.addMenuItem(statusItem);
            this.menu.addMenuItem(authItem);
            this.menu.addMenuItem(accountIndicator);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(nodesMenu);
            this.menu.addMenuItem(accountsMenu);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(shieldItem);
            this.menu.addMenuItem(acceptRoutesItem);
            this.menu.addMenuItem(allowLanItem);
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this.menu.addMenuItem(receiveFilesItem);
            this.menu.addMenuItem(sendMenu);
            this.menu.addMenuItem(exitNodeMenu);
            this.menu.addMenuItem(aboutMenu);
            aboutMenu.menu.addMenuItem(infoMenu);
            aboutMenu.menu.addMenuItem(contributeMenu);
            aboutMenu.menu.addMenuItem(healthMenu);
        }
    }
);



let tailscale;


export default class TailscaleStatusExtension extends Extension {
    enable() {
        cmdTailscaleStatus()

        tailscale = new TailscalePopup(this.path);
        Main.panel.addToStatusArea('tailscale', tailscale, 1);
    }

    disable() {

        tailscale.destroy();
        tailscale = null;
        profiles = [];
        nodes = [];
        nodesMenu = null;
        accountsMenu = null;
        accountIndicator = null;
        exitNodeMenu = null;
        sendMenu = null;
        statusItem = null;
        authItem = null;

        health = null;

        receiveFilesItem = null;
        shieldItem = null;
        acceptRoutesItem = null;
        allowLanItem = null;
        statusSwitchItem = null;
        downloads_path = null;
        icon = null;
        icon_down = null;
        icon_up = null;
        icon_exit_node = null;

    }
}
