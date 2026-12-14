package main

// Windows has no umask: files take the ACL their directory passes down.
func privateFiles() {}
