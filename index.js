(function () {
    // Plain functions and promises only (no async/classes): Revenge evaluates this file directly in Hermes.
    var findByProps = vendetta.metro.findByProps;
    var React = vendetta.metro.common.React;
    var patcher = vendetta.patcher;
    var logger = vendetta.logger;

    var PLACEHOLDER = "** **"; // renders as an empty message
    var DELAY_MS = 200; // gap between posting the placeholder and deleting
    var SUPPRESS_NOTIFICATIONS = 4096;

    var unpatchOpen = null;
    var unpatchSheet = null;

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function toast(text) {
        vendetta.ui.toasts.showToast(text, vendetta.ui.assets.getAssetIDByName("Small"));
    }

    function del(rest, channelId, id, retries) {
        return rest.del({ url: "/channels/" + channelId + "/messages/" + id }).catch(function (err) {
            if (err && err.status === 404) return; // already gone
            if (!err || err.status !== 429 || retries <= 0) throw err;
            var wait = ((err.body && err.body.retry_after) || 1) * 1000;
            return sleep(wait + 50).then(function () { return del(rest, channelId, id, retries - 1); });
        });
    }

    // Post a blank message whose nonce is the original's id, so message loggers
    // overwrite their copy with it, then delete both.
    function silentDelete(channelId, messageId) {
        var rest = findByProps("get", "post", "del", "patch");
        return rest.post({
            url: "/channels/" + channelId + "/messages",
            body: {
                content: PLACEHOLDER,
                flags: SUPPRESS_NOTIFICATIONS,
                mobile_network_type: "unknown",
                nonce: messageId,
                tts: false
            }
        }).then(function (res) {
            return sleep(DELAY_MS)
                .then(function () { return del(rest, channelId, res.body.id, 3); })
                .then(function () { return sleep(100); })
                .then(function () { return del(rest, channelId, messageId, 3); });
        }).catch(function (err) {
            logger.log("[SilentDeleteMerge] " + ((err && err.body && err.body.message) || err));
            toast("Silent delete failed");
        });
    }

    function label(node) {
        var text = node && node.props && (node.props.label || node.props.message);
        return typeof text === "string" ? text.trim().toLowerCase() : "";
    }

    // Swap the handler on "Delete Message" and drop any "Silent Delete" row.
    // Returns true once the Delete Message row has been replaced.
    function rewrite(node, onPress, depth) {
        if (!node || typeof node !== "object" || depth > 40) return false;
        var found = false;
        if (Array.isArray(node)) {
            for (var i = node.length - 1; i >= 0; i--) {
                var text = label(node[i]);
                if (text === "silent delete") {
                    node.splice(i, 1);
                } else if (text === "delete message") {
                    node[i] = React.cloneElement(node[i], { onPress: onPress });
                    found = true;
                } else if (rewrite(node[i], onPress, depth + 1)) {
                    found = true;
                }
            }
            return found;
        }
        var props = node.props;
        if (!props) return false;
        ["children", "content"].forEach(function (key) {
            var child = props[key];
            if (label(child) === "delete message") {
                props[key] = React.cloneElement(child, { onPress: onPress });
                found = true;
            } else if (rewrite(child, onPress, depth + 1)) {
                found = true;
            }
        });
        return found;
    }

    function clearSheet() {
        if (unpatchSheet) unpatchSheet();
        unpatchSheet = null;
    }

    return {
        onLoad: function () {
            var ActionSheet = findByProps("openLazy", "hideActionSheet");

            unpatchOpen = patcher.before("openLazy", ActionSheet, function (args) {
                if (args[1] !== "MessageLongPressActionSheet") return;
                clearSheet();

                var message = args[2] && args[2].message;
                var me = findByProps("getCurrentUser").getCurrentUser();
                // Only your own messages. Others' (moderation) keep the normal delete.
                if (!message || !me || !message.author || message.author.id !== me.id) return;
                // Failed or pending messages don't exist on the server; leave them alone too.
                if (message.state && message.state !== "SENT") return;

                var channelId = message.channel_id;
                var messageId = message.id;

                args[0].then(function (sheet) {
                    if (!unpatchOpen) return; // unloaded while the sheet was loading
                    clearSheet();
                    unpatchSheet = patcher.after("default", sheet, function (_, tree) {
                        var ok = rewrite(tree, function () {
                            ActionSheet.hideActionSheet();
                            silentDelete(channelId, messageId);
                        }, 0);
                        if (!ok) logger.log("[SilentDeleteMerge] Delete Message row not found");
                    });
                });
            });
        },
        onUnload: function () {
            if (unpatchOpen) unpatchOpen();
            unpatchOpen = null;
            clearSheet();
        }
    };
})()
