package main

import (
	"fmt"
	"os"
	"strings"
)

const (
	channelDev               = "dev"
	channelRelease           = "release"
	everythingInstancePrefix = "fast-window-everything"
)

type appIdentity struct {
	Channel        string
	InstanceName   string
	ServiceName    string
	SetupFile      string
	RuntimeDirName string
	AccessFile     string
}

func identityFromEnvironment() (appIdentity, error) {
	return identityForChannelWithInstance(
		os.Getenv("FW_EVERYTHING_CHANNEL"),
		os.Getenv("FW_EVERYTHING_INSTANCE"),
	)
}

func identityForChannel(value string) (appIdentity, error) {
	return identityForChannelWithInstance(value, "")
}

// identityForChannelWithInstance 在渠道默认标识后追加可选隔离实例后缀。
// 后缀为空时完全保持既有命名；非空时只保留 [a-zA-Z0-9_-]，并同步派生
// ServiceName、SetupFile、RuntimeDirName 与 AccessFile，避免命中宿主机默认实例。
func identityForChannelWithInstance(channelValue, instanceValue string) (appIdentity, error) {
	channel, err := normalizeIdentityChannel(channelValue)
	if err != nil {
		return appIdentity{}, err
	}
	instance := sanitizeIdentityInstance(instanceValue)
	instanceName := fmt.Sprintf("%s-%s", everythingInstancePrefix, channel)
	setupFile := fmt.Sprintf("everything-%s-global-setup.json", channel)
	runtimeDirName := fmt.Sprintf("everything-runtime-%s", channel)
	accessFile := fmt.Sprintf("everything-access-%s.json", channel)
	if instance != "" {
		instanceName = fmt.Sprintf("%s-%s", instanceName, instance)
		setupFile = fmt.Sprintf("everything-%s-%s-global-setup.json", channel, instance)
		runtimeDirName = fmt.Sprintf("everything-runtime-%s-%s", channel, instance)
		accessFile = fmt.Sprintf("everything-access-%s-%s.json", channel, instance)
	}
	return appIdentity{
		Channel:        channel,
		InstanceName:   instanceName,
		ServiceName:    fmt.Sprintf("Everything (%s)", instanceName),
		SetupFile:      setupFile,
		RuntimeDirName: runtimeDirName,
		AccessFile:     accessFile,
	}, nil
}

func normalizeIdentityChannel(value string) (string, error) {
	channel := strings.ToLower(strings.TrimSpace(value))
	if channel == "" {
		channel = channelRelease
	}
	switch channel {
	case channelDev, channelRelease:
		return channel, nil
	default:
		return "", fmt.Errorf("unsupported Everything channel: %s", value)
	}
}

// sanitizeIdentityInstance 清洗外部实例名：只保留 [a-zA-Z0-9_-]；
// 清洗后为空表示调用方未要求隔离，调用方继续使用默认命名。
func sanitizeIdentityInstance(value string) string {
	var builder strings.Builder
	for _, ch := range strings.TrimSpace(value) {
		switch {
		case ch >= 'a' && ch <= 'z',
			ch >= 'A' && ch <= 'Z',
			ch >= '0' && ch <= '9',
			ch == '_',
			ch == '-':
			builder.WriteRune(ch)
		}
	}
	return builder.String()
}
