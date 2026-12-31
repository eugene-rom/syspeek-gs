UUID := $(shell python3 -c "import json; print(json.load(open('src/metadata.json'))['uuid'])")
SRCDIR := src
BUILDDIR := build
BUNDLE := $(BUILDDIR)/$(UUID).shell-extension.zip

.PHONY: all clean pack zip install uninstall

all: pack

clean:
	rm -rf $(BUILDDIR)

pack: clean
	mkdir -p $(BUILDDIR)
	gnome-extensions pack $(SRCDIR) \
		--extra-source=icons \
		--out-dir=$(BUILDDIR) \
		--force

zip: pack

install: pack
	gnome-extensions install --force $(BUNDLE)

uninstall:
	gnome-extensions uninstall $(UUID)
